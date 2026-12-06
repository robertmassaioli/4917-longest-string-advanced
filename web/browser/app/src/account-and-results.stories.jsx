import React from "react";
import { AccountView, HistoryView } from "./views.jsx";

const meta = { title: "Volunteer experience/Account & results", parameters: { controls: { disable: true } } };
export default meta;

const personalBests = [
  { programLength: 4, outputLength: "18", program: "RLLR", candidateRange: "prefix 8F31B72 · candidates 0000–03FF" },
  { programLength: 6, outputLength: "42", program: "RLRRLL", candidateRange: "prefix 8F31B72 · candidates 0800–0BFF" },
  { programLength: 8, outputLength: "103", program: "RRLLRLRR", candidateRange: "prefix 4C90A1E · candidates 1400–17FF" },
];

export const AccountRequired = { render: () => <div style={{ padding: 32 }}><AccountView state="guest" /></div> };
export const AccountUnavailable = { render: () => <div style={{ padding: 32 }}><AccountView state="unavailable" error="The account service is currently unavailable." /></div> };
export const IndividualRecord = { render: () => <div style={{ maxWidth: 1000, padding: 32 }}><AccountView state="signed-in" processedRanges={2487} bestByProgramLength={personalBests} /></div> };
export const NoPersonalBestsYet = { render: () => <div style={{ maxWidth: 1000, padding: 32 }}><AccountView state="signed-in" processedRanges={12} bestByProgramLength={[]} /></div> };
export const ContributionHistory = { render: () => <div style={{ maxWidth: 800, padding: 32 }}><HistoryView state="ready" items={[
  { id: "run-a", label: "Range 1 · 1,000 candidates", status: "Validated" },
  { id: "run-b", label: "Range 2 · 10,000 candidates", status: "Pending validation" },
]} /></div> };
