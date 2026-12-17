import React from "react";
import { AccountPageView, AppShell, DevicePerformancePageView, LeaderboardPageView, LiveRunPageView, LoginPageView, RunConfigurationView, RunPreflightView } from "./views.jsx";
import { planCandidateBatch } from "../../candidate-batch-planner.js";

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
  { rank: 1, alias: "MintFox", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000001", processedRanges: 831, maxProgramLength: 15, lifetime: { search: "12000", validation: "940", total: "12940" }, last30Days: { total: "2380" } },
  { rank: 2, alias: "QuietOrbit", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000002", processedRanges: 642, maxProgramLength: 14, lifetime: { search: "10800", validation: "610", total: "11410" }, last30Days: { total: "1900" } },
] };
const currentWinners = { state: "ready", readAt: Date.now(), lengths: [
  { programLength: 8, winners: [
    { program: "BADC0FFE", outputLength: "127", candidateId: "3134980094", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "4294967296" },
      contributors: [{ alias: "MintFox", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000001" }] },
    { program: "CAFEF00D", outputLength: "127", candidateId: "3405705229", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "4294967296" },
      contributors: [{ alias: "QuietOrbit", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000002" }] },
  ] },
] };

export const AccountWithResults = { render: () => <AppShell account={signedInAccount}><AccountPageView account={signedInAccount} /></AppShell> };
export const AccountRequiresSignIn = { render: () => <AppShell account={{ state: "guest" }}><AccountPageView account={{ state: "guest" }} /></AppShell> };
export const Login = { render: () => <AppShell account={{ state: "guest" }}><LoginPageView account={{ state: "guest" }} /></AppShell> };
export const Leaderboard = { render: () => <AppShell account={{ state: "guest" }}><LeaderboardPageView leaderboard={leaderboard} currentWinners={currentWinners} /></AppShell> };
export const RunConfiguration = { render: () => <AppShell account={signedInAccount}><RunConfigurationView accountState="signed-in" campaignState="ready" /></AppShell> };
export const DeviceCheckAndSpeed = { render: () => <AppShell account={signedInAccount}><DevicePerformancePageView device={{ state: "idle" }} /></AppShell> };
const quickSpeedResult = { cpu: { rate: 250_000 }, cpuMulticore: { rate: 1_000_000 }, cpuWorkers: 4, gpu: { rate: 1_000_000_000 }, recommendedBackend: "gpu" };
const leaseBoundPlan = planCandidateBatch({ speedTest: quickSpeedResult, configuredMaximum: 10 });
const runBoundPlan = planCandidateBatch({ speedTest: { ...quickSpeedResult, gpu: { rate: 100_000_000 } }, configuredMaximum: 10, remainingRanges: 2, remainingTimeMs: 3 * 60 * 60 * 1000 });
const promptUploadPlan = planCandidateBatch({ speedTest: { cpu: { rate: 25_000_000 } }, configuredMaximum: 5 });
const slowPlan = planCandidateBatch({ speedTest: { cpu: { rate: 1 }, cpuWorkers: 1 }, configuredMaximum: 10 });
export const RunPreflightTesting = { render: () => <AppShell account={signedInAccount}><RunPreflightView state="testing" progress={{ backend: "cpu-multicore", rate: 1_240_000 }} /></AppShell> };
export const RunPreflightFastestAndLeaseLimit = { render: () => <AppShell account={signedInAccount}><RunPreflightView state="ready" plan={leaseBoundPlan} /></AppShell> };
export const RunPreflightUsingSavedSpeedTest = { render: () => <AppShell account={signedInAccount}><RunPreflightView state="ready" plan={leaseBoundPlan} reusedSavedSpeedTest /></AppShell> };
export const RunPreflightBatchWithinThirtyMinutes = { render: () => <AppShell account={signedInAccount}><RunPreflightView state="ready" plan={promptUploadPlan} /></AppShell> };
export const RunPreflightRemainingTimeAndAllowance = { render: () => <AppShell account={signedInAccount}><RunPreflightView state="ready" plan={runBoundPlan} /></AppShell> };
export const RunPreflightTooSlow = { render: () => <AppShell account={signedInAccount}><RunPreflightView state="ready" plan={slowPlan} /></AppShell> };
export const LiveRun = { render: () => <AppShell account={signedInAccount} liveRun={{ available: true, state: "running" }}><LiveRunPageView state="running" message="WebGPU is evaluating the assigned candidate range." /></AppShell> };
