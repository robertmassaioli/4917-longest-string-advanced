import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { createSiteController } from "./controllers/site-controller.js";
import { AppStyles } from "./app-styles.jsx";
import { AccountPageView, AppShell, CampaignPageView, DevicePerformancePageView, GeneralizationPageView, LeaderboardPageView, LiveRunPageView, LoginPageView, RunConfigurationView, RunPreflightView, ProgramEmulatorPageView } from "./views.jsx";
import { AdminPageView, loadAdminOverview } from "./admin-pages.jsx";
import { planCandidateBatch } from "../../candidate-batch-planner.js";

function useSiteController(controller) {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}

function RoutedApp() {
  const location = useLocation();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const controller = useMemo(() => createSiteController(), []);
  const state = useSiteController(controller);
  const [liveRun, setLiveRun] = useState({ available: false, state: "idle", message: undefined, uploadMessage: undefined });
  const [liveProgress, setLiveProgress] = useState(null);
  const [adminOverview, setAdminOverview] = useState(null);
  const [runPreflight, setRunPreflight] = useState({ state: "idle" });
  const preflightDecision = useRef(null);
  useEffect(() => {
    void controller.initialize();
    const onLiveRunState = event => setLiveRun(event.detail ?? { available: false, state: "idle", message: undefined, uploadMessage: undefined });
    const onRangeProgress = event => {
      const update = event.detail;
      if (!update || typeof update.rangeKey !== "string") return;
      setLiveProgress(previous => {
        const sameRange = previous?.rangeKey === update.rangeKey;
        const history = sameRange ? [...(previous.history ?? [])] : [];
        const last = history.at(-1);
        if (!last || last.completed !== update.completed || last.updatedAt !== update.updatedAt) {
          history.push({ completed: update.completed, updatedAt: update.updatedAt });
        }
        return { ...update, history: history.slice(-60) };
      });
    };
    const onNavigateLiveRun = () => navigateRef.current("/live-run");
    const onRunPreflight = async event => {
      const request = { resolve: event.detail.resolve, reject: event.detail.reject };
      preflightDecision.current = request;
      const savedSpeedTest = event.detail.speedTest;
      setRunPreflight({ state: "testing" });
      try {
        const result = savedSpeedTest ?? await controller.runSpeedTest();
        if (preflightDecision.current !== request) return;
        if (!result) throw new Error(controller.getSnapshot().speedTest.error || "The speed test could not measure an evaluator.");
        if (!savedSpeedTest) {
          try { localStorage.setItem("p18-last-speed-test-v1", JSON.stringify(result)); }
          catch { /* The result remains available for this run if browser storage is unavailable. */ }
        }
        const plan = planCandidateBatch({ ...event.detail.planOptions, speedTest: result });
        setRunPreflight({ state: "ready", plan, progress: null, reusedSavedSpeedTest: Boolean(savedSpeedTest) });
        preflightDecision.current = { ...request, result, plan };
      } catch (error) {
        if (preflightDecision.current !== request) return;
        setRunPreflight({ state: "error", error: error.message });
        request.reject(error);
        preflightDecision.current = null;
      }
    };
    const onCancelRunPreflight = () => {
      preflightDecision.current?.reject(new Error("Run start cancelled."));
      preflightDecision.current = null;
      controller.cancelSpeedTest();
      setRunPreflight({ state: "idle" });
    };
    const onContinueRunPreflight = () => {
      const decision = preflightDecision.current;
      if (!decision || decision.plan.batchSize < 1) return;
      decision.resolve({ result: decision.result, plan: decision.plan });
      preflightDecision.current = null;
      setRunPreflight({ state: "idle" });
    };
    window.addEventListener("p18:live-run-state", onLiveRunState);
    window.addEventListener("p18:range-progress", onRangeProgress);
    window.addEventListener("p18:navigate-live-run", onNavigateLiveRun);
    window.addEventListener("p18:run-preflight", onRunPreflight);
    window.addEventListener("p18:cancel-run-preflight", onCancelRunPreflight);
    window.addEventListener("p18:continue-run-preflight", onContinueRunPreflight);
    // The legacy solve engine owns worker, lease, persistence, pause and stop lifecycles.
    // It binds only after React has committed the matching controls to the document.
    // This module is served by the local service (and proxied by Vite during
    // development), not bundled from the React app's source tree.
    const legacyUiModuleUrl = "/ui.js";
    void import(/* @vite-ignore */ legacyUiModuleUrl).then(() => window.dispatchEvent(new Event("p18:request-live-run-state")));
    return () => {
      window.removeEventListener("p18:live-run-state", onLiveRunState);
      window.removeEventListener("p18:range-progress", onRangeProgress);
      window.removeEventListener("p18:navigate-live-run", onNavigateLiveRun);
      window.removeEventListener("p18:run-preflight", onRunPreflight);
      window.removeEventListener("p18:cancel-run-preflight", onCancelRunPreflight);
      window.removeEventListener("p18:continue-run-preflight", onContinueRunPreflight);
      controller.dispose();
    };
  }, [controller]);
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
  const onSignOut = () => void controller.signOut();
  return <AppShell account={state.account} leaderboard={state.leaderboard} personalWinners={state.personalWinners} onSignOut={onSignOut} liveRun={liveRun} adminOverview={adminOverview}>
    <div hidden={location.pathname !== "/"}>
      <CampaignPageView
        account={state.account}
        campaignState={state.campaigns.state}
        onConfigureRun={onGetStarted}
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
      <LiveRunPageView state={liveRun.state} message={liveRun.message} uploadMessage={liveRun.uploadMessage} progress={liveProgress} />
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
      <Route path="/account" element={<AccountPageView account={state.account} onSaveAlias={(alias, optedIn) => controller.saveAlias(alias, optedIn)} />} />
      <Route path="/login" element={<LoginPageView account={state.account} />} />
      <Route path="/leaderboard" element={<LeaderboardPageView leaderboard={state.leaderboard} onRetry={() => void controller.refreshLeaderboard()} />} />
      <Route path="/admin/campaign-operations" element={<AdminPageView overview={adminOverview} refresh={refreshAdminOverview} />} />
      <Route path="/admin/trust-review" element={<AdminPageView overview={adminOverview} refresh={refreshAdminOverview} />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
    <RunPreflightView state={runPreflight.state} progress={state.speedTest.progress} histories={state.speedTest.histories} plan={runPreflight.plan} reusedSavedSpeedTest={runPreflight.reusedSavedSpeedTest}
      onCancel={() => window.dispatchEvent(new Event("p18:cancel-run-preflight"))}
      onContinue={() => window.dispatchEvent(new Event("p18:continue-run-preflight"))}/>
  </AppShell>;
}

function App() {
  return <><AppStyles /><BrowserRouter><RoutedApp /></BrowserRouter></>;
}

createRoot(document.getElementById("app")).render(<App />);
