import React, { useEffect, useMemo, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { createSiteController } from "./controllers/site-controller.js";
import { AccountPageView, AppShell, CampaignPageView, LeaderboardPageView, LoginPageView, RunConfigurationView } from "./views.jsx";
import "./styles.css";

function useSiteController(controller) {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}

function RoutedApp() {
  const location = useLocation();
  const navigate = useNavigate();
  const controller = useMemo(() => createSiteController(), []);
  const state = useSiteController(controller);
  useEffect(() => {
    void controller.initialize();
    // The legacy solve engine owns worker, lease, persistence, pause and stop lifecycles.
    // It binds only after React has committed the matching controls to the document.
    // This module is served by the local service (and proxied by Vite during
    // development), not bundled from the React app's source tree.
    const legacyUiModuleUrl = "/ui.js";
    void import(/* @vite-ignore */ legacyUiModuleUrl);
    return () => controller.dispose();
  }, [controller]);
  const onGetStarted = () => {
    if (state.account.state !== "signed-in") {
      navigate("/login");
      return;
    }
    navigate("/run-configuration");
  };
  const onSignOut = () => void controller.signOut();
  return <AppShell account={state.account} onSignOut={onSignOut}>
    <div hidden={location.pathname !== "/"}>
      <CampaignPageView
        account={state.account}
        campaignState={state.campaigns.state}
        device={state.device}
        unsupported={state.unsupported}
        onConfigureRun={onGetStarted}
        onDeviceCheck={() => void controller.checkDevice()}
        onDeviceCancel={() => controller.cancelDeviceCheck()}
      />
    </div>
    <div hidden={location.pathname !== "/run-configuration"}>
      <RunConfigurationView accountState={state.account.state} campaignState={location.pathname === "/run-configuration" ? state.campaigns.state : "loading"}/>
    </div>
    <Routes>
      <Route path="/" element={null} />
      <Route path="/run-configuration" element={null} />
      <Route path="/account" element={<AccountPageView account={state.account} />} />
      <Route path="/login" element={<LoginPageView account={state.account} />} />
      <Route path="/leaderboard" element={<LeaderboardPageView leaderboard={state.leaderboard} onRetry={() => void controller.refreshLeaderboard()} />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  </AppShell>;
}

function App() {
  return <BrowserRouter><RoutedApp /></BrowserRouter>;
}

createRoot(document.getElementById("app")).render(<App />);
