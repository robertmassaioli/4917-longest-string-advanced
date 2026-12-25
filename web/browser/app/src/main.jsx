import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import { createSiteController } from "./controllers/site-controller.js";
import { createRunController } from "./controllers/run-controller.js";
import { AppStyles } from "./app-styles.jsx";
import { AccountPageView, AppShell, CampaignPageView, DevicePerformancePageView, GeneralizationPageView, LeaderboardPageView, LiveRunPageView, LoginPageView, RunConfigurationView, RunPreflightView, ProgramEmulatorPageView } from "./views.jsx";
import { AdminPageView, loadAdminOverview } from "./admin-pages.jsx";
import { ContributorProfilePageView } from "./contributor-profile.jsx";
import { planCandidateBatch } from "../../candidate-batch-planner.js";
import { buildRunConfiguration } from "../../run-configuration.js";
import { readSavedRunConfiguration } from "../../run-configuration-storage.js";
import { isWithinLocalSchedule } from "../../run-schedule.js";

function useSiteController(controller) {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}

function ContributorProfileRoute({ controller, state }) {
  const { robohashId } = useParams();
  useEffect(() => {
    // Profiles are usually opened from far down the leaderboard; start at the top.
    window.scrollTo(0, 0);
    void controller.loadContributorProfile(robohashId);
  }, [controller, robohashId]);
  const current = state.contributorProfile.robohashId === robohashId ? state.contributorProfile : { state: "loading", robohashId };
  return <ContributorProfilePageView contributorProfile={current} account={state.account}
    onRetry={() => void controller.loadContributorProfile(robohashId)}/>;
}

function RoutedApp() {
  const location = useLocation();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const controller = useMemo(() => createSiteController(), []);
  const runController = useMemo(() => createRunController({ runPreflight: async () => {
    const result = controller.getSnapshot().speedTest.result ?? await controller.runSpeedTest();
    if (!result?.recommendedBackend) throw new Error(controller.getSnapshot().speedTest.error || "The speed test could not measure a usable evaluator.");
    return { result };
  } }), [controller]);
  const state = useSiteController(controller);
  const liveRun = useSiteController(runController);
  const [adminOverview, setAdminOverview] = useState(null);
  const [runPreflight, setRunPreflight] = useState({ state: "idle" });
  const preflightConfig = useRef(null);
  useEffect(() => {
    void controller.initialize();
    void runController.initialize();
    return () => {
      controller.dispose();
      runController.dispose();
    };
  }, [controller, runController]);
  useEffect(() => { runController.setAccountState(state.account.state, state.account.robohashId); },
    [runController, state.account.state, state.account.robohashId]);
  useEffect(() => {
    if (runPreflight.state === "testing") {
      const saved = state.speedTest.result;
      const speedPromise = saved ? Promise.resolve(saved) : controller.runSpeedTest();
      void speedPromise.then(result => {
        if (!preflightConfig.current) return;
        if (!result) throw new Error(controller.getSnapshot().speedTest.error || "The speed test could not measure an evaluator.");
        return fetch("/api/v1/config", { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/protobuf" } })
          .then(async response => {
            if (!response.ok) throw new Error(`Server returned ${response.status}`);
            const { ConfigurationResponse } = await import("../../protobuf-api.js");
            return ConfigurationResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
          }).then(server => {
            const config = preflightConfig.current;
            const remainingRanges = Math.min(10, Number(config.allowance ?? 10));
            const remainingTimeMs = config.deadlineAt ? Math.max(0, Date.parse(config.deadlineAt) - Date.now())
              : config.durationMs ?? (config.mode === "schedule" ? scheduleWindowRemaining(config.schedule) : Infinity);
            const plan = planCandidateBatch({ speedTest: result, backend: config.backend, leaseDurationMs: Number(server.maxLeaseDurationMs),
              configuredMaximum: Number(readSavedRunConfiguration()?.requestedRanges ?? 5), remainingRanges, remainingTimeMs });
            setRunPreflight({ state: "ready", plan, result, reusedSavedSpeedTest: Boolean(saved) });
          });
      }).catch(error => setRunPreflight({ state: "error", error: error.message }));
    }
  }, [runPreflight.state]);
  useEffect(() => {
    let active = true;
    if (state.account.state !== "signed-in") { setAdminOverview(null); return () => { active = false; }; }
    void loadAdminOverview().then(value => { if (active) setAdminOverview(value); }).catch(() => { if (active) setAdminOverview(null); });
    return () => { active = false; };
  }, [state.account.state, state.account.user?.email]);
  const refreshAdminOverview = async () => {
    try { const value = await loadAdminOverview(); setAdminOverview(value); return value; }
    catch { setAdminOverview(null); return null; }
  };
  const onGetStarted = () => {
    if (state.account.state !== "signed-in") {
      navigate("/login");
      return;
    }
    navigate("/run-configuration");
  };
  const onStartRun = () => {
    if (state.account.state !== "signed-in") { navigate("/login"); return; }
    try {
      const campaign = state.campaigns.items[0];
      const saved = readSavedRunConfiguration() ?? {};
      const values = { mode: "manual", count: "100", allowance: "268435456", requestedRanges: 5,
        backend: "auto", cpuWorkers: "auto", intensity: "balanced", scheduleWeekdays: ["mon", "tue", "wed", "thu", "fri"],
        scheduleStart: "09:00", scheduleEnd: "17:00", durationValue: "10", durationUnit: "minutes", ...saved };
      preflightConfig.current = buildRunConfiguration({ campaign, values,
        nowEpochMs: Date.now(), nowMonoMs: performance.now(), localTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" });
      if (preflightConfig.current.mode === "schedule" && !isWithinLocalSchedule(new Date(), preflightConfig.current.schedule)) {
        const config = preflightConfig.current;
        preflightConfig.current = null;
        navigate("/live-run");
        void runController.start(config);
        return;
      }
      setRunPreflight({ state: "testing" });
      navigate("/live-run");
    } catch (error) { setRunPreflight({ state: "error", error: error.message }); }
  };
  const onContinueRunPreflight = () => {
    if (!preflightConfig.current || !runPreflight.result || !runPreflight.plan?.batchSize) return;
    navigate("/live-run");
    void runController.start(preflightConfig.current, { result: runPreflight.result, plan: runPreflight.plan });
    preflightConfig.current = null;
    setRunPreflight({ state: "idle" });
  };
  const onCancelRunPreflight = () => { controller.cancelSpeedTest(); preflightConfig.current = null; setRunPreflight({ state: "idle" }); };
  const onSignOut = () => void controller.signOut();
  return <AppShell account={state.account} leaderboard={state.leaderboard} personalWinners={state.personalWinners} onSignOut={onSignOut} liveRun={liveRun} adminOverview={adminOverview}>
    <div hidden={location.pathname !== "/"}>
      <CampaignPageView
        account={state.account}
        campaignState={state.campaigns.state}
        onConfigureRun={onGetStarted}
        onStartRun={onStartRun}
      />
    </div>
    <div hidden={location.pathname !== "/device"}>
      <DevicePerformancePageView
        device={state.device}
        speedTest={state.speedTest}
        unsupported={state.unsupported}
        onDeviceCheck={() => void controller.checkDevice()}
        onDeviceCancel={() => controller.cancelDeviceCheck()}
        onSpeedTest={() => void controller.runSpeedTest()}
        onSpeedTestCancel={() => controller.cancelSpeedTest()}
      />
    </div>
    <div hidden={location.pathname !== "/live-run"}>
      <LiveRunPageView {...liveRun} onPause={() => void runController.pause()} onResume={() => void runController.resume()} onStop={() => void runController.stop()} onSwitchToCpu={() => void runController.switchToCpu()}/>
    </div>
    <div hidden={location.pathname !== "/run-configuration"}>
      <RunConfigurationView accountState={state.account.state} campaignState={location.pathname === "/run-configuration" ? state.campaigns.state : "loading"}/>
    </div>
    {location.pathname === "/generalize" && <GeneralizationPageView/>}
    {location.pathname === "/emulator" && <ProgramEmulatorPageView account={state.account} publicWinners={state.publicWinners} personalWinners={state.personalWinners} onRetryPersonalWinners={() => void controller.refreshPersonalWinners()} onRetryPublicWinners={() => void controller.refreshPublicWinners()}/>}
    <Routes>
      <Route path="/" element={null} />
      <Route path="/device" element={null} />
      <Route path="/live-run" element={null} />
      <Route path="/run-configuration" element={null} />
      <Route path="/generalize" element={null} />
      <Route path="/emulator" element={null} />
      <Route path="/account" element={<AccountPageView account={state.account} onSaveAlias={(alias, optedIn) => controller.saveAlias(alias, optedIn)} onSetProfilePrivate={makePrivate => controller.setProfilePrivate(makePrivate)} />} />
      <Route path="/login" element={<LoginPageView account={state.account} />} />
      <Route path="/leaderboard" element={<LeaderboardPageView leaderboard={state.leaderboard}
        currentWinners={state.currentWinners} onRetry={() => void controller.refreshLeaderboard()}
        onRetryCurrentWinners={() => void controller.refreshCurrentWinners()} />} />
      <Route path="/contributors/:robohashId" element={<ContributorProfileRoute controller={controller} state={state} />} />
      <Route path="/admin/campaign-operations" element={<AdminPageView overview={adminOverview} refresh={refreshAdminOverview} />} />
      <Route path="/admin/trust-review" element={<AdminPageView overview={adminOverview} refresh={refreshAdminOverview} />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
    <RunPreflightView state={runPreflight.state} error={runPreflight.error} progress={state.speedTest.progress} histories={state.speedTest.histories} plan={runPreflight.plan} reusedSavedSpeedTest={runPreflight.reusedSavedSpeedTest}
      onCancel={onCancelRunPreflight} onContinue={onContinueRunPreflight}/>
  </AppShell>;
}

function App() {
  return <><AppStyles /><BrowserRouter><RoutedApp /></BrowserRouter></>;
}

function scheduleWindowRemaining(schedule) {
  if (!schedule) return 0;
  const now = new Date();
  if (!isWithinLocalSchedule(now, schedule)) return 0;
  const minute = 60_000 - (now.getSeconds() * 1000 + now.getMilliseconds());
  for (let index = 0; index < 24 * 60; index++) {
    const offset = minute + index * 60_000;
    if (!isWithinLocalSchedule(new Date(now.getTime() + offset), schedule)) return offset;
  }
  return 24 * 60 * 60_000;
}

createRoot(document.getElementById("app")).render(<App />);
