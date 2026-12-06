import React from "react";
import { AppShell, SolveSetupView } from "./views.jsx";

const meta = { title: "Volunteer experience/Campaign", parameters: { controls: { disable: true } } };
export default meta;

function CampaignStory({ account = { state: "guest" }, campaignState = "ready" }) {
  return <AppShell account={account}>
    <div className="page-container">
      <SolveSetupView campaignState={campaignState} accountState={account.state} />
    </div>
  </AppShell>;
}

export const CampaignSignedOut = { render: () => <CampaignStory /> };
export const CampaignSignedIn = { render: () => <CampaignStory account={{ state: "signed-in", processedRanges: 2487 }} /> };
export const CampaignsLoading = { render: () => <CampaignStory campaignState="loading" /> };
export const NoCampaigns = { render: () => <CampaignStory campaignState="empty" /> };
export const CampaignServiceUnavailable = { render: () => <CampaignStory campaignState="unavailable" /> };
export const SetupUnavailable = { render: () => <div style={{ padding: 32 }}><SolveSetupView campaignState="unavailable" /></div> };
