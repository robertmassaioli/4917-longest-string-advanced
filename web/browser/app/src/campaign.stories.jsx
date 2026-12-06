import React from "react";
import { AppShell, CampaignPageView } from "./views.jsx";

const meta = { title: "Volunteer experience/Campaign", parameters: { controls: { disable: true } } };
export default meta;

const campaign = (account, campaignState) => <AppShell account={account}><CampaignPageView account={account} campaignState={campaignState} /></AppShell>;

export const CampaignSignedOut = { render: () => campaign({ state: "guest" }, "ready") };
export const CampaignSignedIn = { render: () => campaign({ state: "signed-in", processedRanges: 2487 }, "ready") };
export const CampaignsLoading = { render: () => campaign({ state: "guest" }, "loading") };
export const NoCampaigns = { render: () => campaign({ state: "guest" }, "empty") };
export const CampaignServiceUnavailable = { render: () => campaign({ state: "guest" }, "unavailable") };
