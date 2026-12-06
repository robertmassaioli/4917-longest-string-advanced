import React from "react";
import { AccountView, CapabilityNotice, DeviceCheckView, HistoryView, LeaderboardView, RunDashboardView, SolveSetupView, VolunteerPage } from "./views.jsx";

const meta = { title: "Volunteer experience/Pages", parameters: { controls: { disable: true } } };
export default meta;

export const GuestLanding = { render: () => <VolunteerPage campaignState="ready" campaignCount={3} /> };
export const CampaignsLoading = { render: () => <VolunteerPage campaignState="loading" campaignCount={0} /> };
export const NoCampaigns = { render: () => <VolunteerPage campaignState="empty" campaignCount={0} /> };
export const CampaignServiceUnavailable = { render: () => <VolunteerPage campaignState="unavailable" campaignCount={0} /> };
export const SignedInVolunteer = { render: () => <VolunteerPage account={{ state: "signed-in" }} campaignState="ready" campaignCount={2} /> };
export const DeviceCheckRunning = { render: () => <DeviceCheckView state="checking" /> };
export const DeviceCheckResults = { render: () => <DeviceCheckView state="complete" result={{ cpu: { rate: 182_400 }, gpu: { rate: 2_450_000 } }} /> };
export const DeviceCheckWithoutWebGpu = { render: () => <DeviceCheckView state="complete" result={{ cpu: { rate: 182_400 }, gpu: { reason: "WebGPU is unavailable" } }} /> };
export const DeviceCheckFailed = { render: () => <DeviceCheckView state="error" error="The WASM CPU evaluator is unavailable." /> };
export const BrowserUnsupported = { render: () => <div style={{ padding: 32 }}><CapabilityNotice state="unsupported" /></div> };
export const SetupCampaignUnavailable = { render: () => <SolveSetupView campaignState="unavailable" /> };
export const RunIdle = { render: () => <RunDashboardView /> };
export const RunActive = { render: () => <RunDashboardView state="running" message="WebGPU is evaluating the assigned candidate unit." /> };
export const RunPaused = { render: () => <RunDashboardView state="paused" message="Paused by you. No additional candidates will be started." /> };
export const RunUploading = { render: () => <RunDashboardView state="uploading" message="Unit complete. Waiting for the server to acknowledge the result." uploadMessage="Upload pending · retrying safely" /> };
export const RunLeaseLost = { render: () => <RunDashboardView state="paused" message="This assignment could not be renewed. Its partial unit will not be submitted." /> };
export const RunCompleted = { render: () => <RunDashboardView state="completed" message="Your candidate allowance is complete. Create a new run when you are ready." /> };
export const LeaderboardPopulated = { render: () => <LeaderboardView state="ready" refreshedAt={Date.now()} rows={[
  { rank: 1, alias: "MintFox", lifetime: { search: "12000", validation: "940", total: "12940" }, last30Days: { total: "2380" } },
  { rank: 2, alias: "QuietOrbit", lifetime: { search: "10800", validation: "610", total: "11410" }, last30Days: { total: "1900" } },
  { rank: 3, alias: "HaltingProblem", lifetime: { search: "7800", validation: "1210", total: "9010" }, last30Days: { total: "1640" } },
]} /> };
export const LeaderboardLoading = { render: () => <LeaderboardView state="loading" /> };
export const LeaderboardEmpty = { render: () => <LeaderboardView state="empty" /> };
export const LeaderboardUnavailable = { render: () => <LeaderboardView state="error" /> };
export const AccountGuest = { render: () => <div style={{ padding: 32 }}><AccountView state="guest" /></div> };
export const AccountUnavailable = { render: () => <div style={{ padding: 32 }}><AccountView state="unavailable" error="The account service is currently unavailable." /></div> };
export const ContributionHistory = { render: () => <div style={{ maxWidth: 800, padding: 32 }}><HistoryView state="ready" items={[
  { id: "run-a", label: "Length 4 · 1,000 candidates", status: "Validated" },
  { id: "run-b", label: "Length 6 · 10,000 candidates", status: "Pending validation" },
]} /></div> };
