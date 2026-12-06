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
    void import(/* @vite-ignore */ "/ui.js");
    return () => controller.dispose();
  }, [controller]);
  const campaignCount = state.campaigns.items.length;
  return <VolunteerPage
    account={state.account}
    campaignState={state.campaigns.state}
    campaignCount={campaignCount}
    leaderboard={state.leaderboard}
    device={state.device}
    unsupported={state.unsupported}
    onGetStarted={() => document.querySelector("#volunteer")?.scrollIntoView({ behavior: "smooth" })}
    onSignIn={() => document.querySelector("#account-options")?.scrollIntoView({ behavior: "smooth", block: "center" })}
    onSignOut={() => void controller.signOut()}
    onDeviceCheck={() => void controller.checkDevice()}
    onDeviceCancel={() => controller.cancelDeviceCheck()}
    onLeaderboardRetry={() => void controller.refreshLeaderboard()}
  />;
}

createRoot(document.getElementById("app")).render(<App />);
