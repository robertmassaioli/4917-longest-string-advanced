import React, { useEffect, useMemo, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { createSiteController } from "./controllers/site-controller.js";
import { VolunteerPage } from "./views.jsx";
import "./styles.css";

function useSiteController(controller) {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}

function App() {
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
  return <VolunteerPage
    account={state.account}
    campaignState={state.campaigns.state}
    leaderboard={state.leaderboard}
    device={state.device}
    unsupported={state.unsupported}
    onGetStarted={() => document.querySelector(state.account.state === "signed-in" ? "#volunteer" : "#account-options")?.scrollIntoView({ behavior: "smooth", block: "center" })}
    onSignIn={() => document.querySelector("#account-options")?.scrollIntoView({ behavior: "smooth", block: "center" })}
    onSignOut={() => void controller.signOut()}
    onDeviceCheck={() => void controller.checkDevice()}
    onDeviceCancel={() => controller.cancelDeviceCheck()}
    onLeaderboardRetry={() => void controller.refreshLeaderboard()}
  />;
}

createRoot(document.getElementById("app")).render(<App />);
