import React from "react";
import { LeaderboardView } from "./views.jsx";

const meta = { title: "Volunteer experience/Leaderboard", parameters: { controls: { disable: true } } };
export default meta;

const contributor = (alias, aliasSelected, robohashId) => ({ alias, aliasSelected, robohashId });
const currentWinners = { state: "ready", readAt: Date.now(), lengths: [
  { programLength: 1, winners: [
    { program: "8", outputLength: "6", candidateId: "8", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "16" }, contributors: [contributor("MintFox", true, "00000000-0000-4000-8000-000000000001")] },
  ] },
  { programLength: 2, winners: [
    { program: "8A", outputLength: "44", candidateId: "138", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "256" }, contributors: [contributor("QuietOrbit", true, "00000000-0000-4000-8000-000000000002"), contributor("HaltingProblem", true, "00000000-0000-4000-8000-000000000003")] },
    { program: "F3", outputLength: "44", candidateId: "243", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "256" }, contributors: [contributor("HaltingProblem", true, "00000000-0000-4000-8000-000000000003")] },
  ] },
  { programLength: 4, winners: [
    { program: "C0DE", outputLength: "78", candidateId: "49374", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "65536" }, contributors: [contributor("MintFox", true, "00000000-0000-4000-8000-000000000001")] },
    { program: "A11E", outputLength: "78", candidateId: "41246", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "65536" }, contributors: [contributor("No alias selected", false, "00000000-0000-4000-8000-000000000004")] },
  ] },
  { programLength: 8, winners: [
    { program: "BADC0FFE", outputLength: "127", candidateId: "3134980094", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "4294967296" }, contributors: [contributor("QuietOrbit", true, "00000000-0000-4000-8000-000000000002")] },
    { program: "CAFEF00D", outputLength: "127", candidateId: "3405705229", semanticsRevision: "sem-v1", candidateRange: { startId: "0", endId: "4294967296" }, contributors: [contributor("HaltingProblem", true, "00000000-0000-4000-8000-000000000003")] },
  ] },
] };

export const Populated = { render: () => <LeaderboardView state="ready" refreshedAt={Date.now()} currentWinners={currentWinners} rows={[
  { rank: 1, alias: "MintFox", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000001", processedRanges: 831, maxProgramLength: 15, lifetime: { search: "12000", validation: "940", total: "12940" }, last30Days: { total: "2380" } },
  { rank: 2, alias: "QuietOrbit", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000002", processedRanges: 642, maxProgramLength: 14, lifetime: { search: "10800", validation: "610", total: "11410" }, last30Days: { total: "1900" } },
  { rank: 3, alias: "HaltingProblem", aliasSelected: true, robohashId: "00000000-0000-4000-8000-000000000003", processedRanges: 580, maxProgramLength: 13, lifetime: { search: "7800", validation: "1210", total: "9010" }, last30Days: { total: "1640" } },
  { rank: 4, alias: "No alias selected", aliasSelected: false, robohashId: "00000000-0000-4000-8000-000000000004", processedRanges: 214, maxProgramLength: 12, lifetime: { search: "3200", validation: "120", total: "3320" }, last30Days: { total: "450" } },
]} /> };
export const Loading = { render: () => <LeaderboardView state="loading" /> };
export const Empty = { render: () => <LeaderboardView state="empty" /> };
export const Unavailable = { render: () => <LeaderboardView state="error" /> };

// Proposal 046: past 1,000 tied programs at a score, the rest are counted but not listed.
const cappedTies = { ...currentWinners, lengths: currentWinners.lengths.map(group =>
  group.programLength === 8 ? { ...group, tiedPrograms: 1_482 } : group) };
export const CappedTies = { render: () => <LeaderboardView state="ready" refreshedAt={Date.now()} currentWinners={cappedTies} rows={[]} /> };
