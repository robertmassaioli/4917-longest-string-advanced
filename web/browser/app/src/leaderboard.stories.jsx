import React from "react";
import { LeaderboardView } from "./views.jsx";

const meta = { title: "Volunteer experience/Leaderboard", parameters: { controls: { disable: true } } };
export default meta;

export const Populated = { render: () => <LeaderboardView state="ready" refreshedAt={Date.now()} rows={[
  { rank: 1, alias: "MintFox", processedRanges: 831, maxProgramLength: 15, lifetime: { search: "12000", validation: "940", total: "12940" }, last30Days: { total: "2380" } },
  { rank: 2, alias: "QuietOrbit", processedRanges: 642, maxProgramLength: 14, lifetime: { search: "10800", validation: "610", total: "11410" }, last30Days: { total: "1900" } },
  { rank: 3, alias: "HaltingProblem", processedRanges: 580, maxProgramLength: 13, lifetime: { search: "7800", validation: "1210", total: "9010" }, last30Days: { total: "1640" } },
]} /> };
export const Loading = { render: () => <LeaderboardView state="loading" /> };
export const Empty = { render: () => <LeaderboardView state="empty" /> };
export const Unavailable = { render: () => <LeaderboardView state="error" /> };
