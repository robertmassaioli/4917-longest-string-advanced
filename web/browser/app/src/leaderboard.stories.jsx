import React from "react";
import { LeaderboardView } from "./views.jsx";

const meta = { title: "Volunteer experience/Leaderboard", parameters: { controls: { disable: true } } };
export default meta;

export const Populated = { render: () => <LeaderboardView state="ready" refreshedAt={Date.now()} rows={[
  { rank: 1, alias: "MintFox", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000001", processedRanges: 831, maxProgramLength: 15, lifetime: { search: "12000", validation: "940", total: "12940" }, last30Days: { total: "2380" } },
  { rank: 2, alias: "QuietOrbit", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000002", processedRanges: 642, maxProgramLength: 14, lifetime: { search: "10800", validation: "610", total: "11410" }, last30Days: { total: "1900" } },
  { rank: 3, alias: "HaltingProblem", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000003", processedRanges: 580, maxProgramLength: 13, lifetime: { search: "7800", validation: "1210", total: "9010" }, last30Days: { total: "1640" } },
  { rank: 4, alias: "No alias selected", aliasSelected: false, robohashId: "00000000-0000-4000-8000-000000000004", processedRanges: 214, maxProgramLength: 12, lifetime: { search: "3200", validation: "120", total: "3320" }, last30Days: { total: "450" } },
]} /> };
export const Loading = { render: () => <LeaderboardView state="loading" /> };
export const Empty = { render: () => <LeaderboardView state="empty" /> };
export const Unavailable = { render: () => <LeaderboardView state="error" /> };
