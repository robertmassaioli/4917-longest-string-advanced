import React from "react";
import { VolunteerPage } from "./views.jsx";

const meta = { title: "Volunteer experience/Campaign", parameters: { controls: { disable: true } } };
export default meta;

export const CampaignSignedOut = { render: () => <VolunteerPage campaignState="ready" /> };
export const CampaignSignedIn = { render: () => <VolunteerPage account={{ state: "signed-in", processedRanges: 2487 }} campaignState="ready" /> };
export const CampaignsLoading = { render: () => <VolunteerPage campaignState="loading" /> };
export const NoCampaigns = { render: () => <VolunteerPage campaignState="empty" /> };
export const CampaignServiceUnavailable = { render: () => <VolunteerPage campaignState="unavailable" /> };
