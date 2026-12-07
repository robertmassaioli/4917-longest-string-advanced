import React from "react";
import { AccountPageView, AppShell, DevicePerformancePageView, LeaderboardPageView, LiveRunPageView, LoginPageView, RunConfigurationView } from "./views.jsx";

const meta = { title: "Volunteer experience/Site pages", parameters: { controls: { disable: true } } };
export default meta;

const signedInAccount = {
  state: "signed-in",
  processedRanges: 2487,
  bestByProgramLength: [
    { programLength: 4, outputLength: "18", program: "RLLR", candidateRange: "prefix 8F31B72 · candidates 0000–03FF" },
    { programLength: 8, outputLength: "103", program: "RRLLRLRR", candidateRange: "prefix 4C90A1E · candidates 1400–17FF" },
  ],
};

const leaderboard = { state: "ready", refreshedAt: Date.now(), rows: [
  { rank: 1, alias: "MintFox", processedRanges: 831, maxProgramLength: 15, lifetime: { search: "12000", validation: "940", total: "12940" }, last30Days: { total: "2380" } },
  { rank: 2, alias: "QuietOrbit", processedRanges: 642, maxProgramLength: 14, lifetime: { search: "10800", validation: "610", total: "11410" }, last30Days: { total: "1900" } },
] };

export const AccountWithResults = { render: () => <AppShell account={signedInAccount}><AccountPageView account={signedInAccount} /></AppShell> };
export const AccountRequiresSignIn = { render: () => <AppShell account={{ state: "guest" }}><AccountPageView account={{ state: "guest" }} /></AppShell> };
export const Login = { render: () => <AppShell account={{ state: "guest" }}><LoginPageView account={{ state: "guest" }} /></AppShell> };
export const Leaderboard = { render: () => <AppShell account={{ state: "guest" }}><LeaderboardPageView leaderboard={leaderboard} /></AppShell> };
export const RunConfiguration = { render: () => <AppShell account={signedInAccount}><RunConfigurationView accountState="signed-in" campaignState="ready" /></AppShell> };
export const DeviceCheckAndSpeed = { render: () => <AppShell account={signedInAccount}><DevicePerformancePageView device={{ state: "idle" }} /></AppShell> };
export const LiveRun = { render: () => <AppShell account={signedInAccount} liveRun={{ available: true, state: "running" }}><LiveRunPageView state="running" message="WebGPU is evaluating the assigned candidate range." /></AppShell> };
