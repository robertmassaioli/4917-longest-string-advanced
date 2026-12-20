import React from "react";
import { ContributorProfilePageView, ProfilePrivacySettingsView } from "./contributor-profile.jsx";

const meta = { title: "Volunteer experience/Contributor profile", parameters: { controls: { disable: true } } };
export default meta;

const DAY = 86_400_000;
const currentMonday = (() => { const today = Math.floor(Date.now() / DAY); return today - ((today + 3) % 7); })();
const weeks = (credit, ranges) => credit.map((value, index) => ({ weekStartDay: currentMonday - (credit.length - 1 - index) * 7, credit: String(value), ranges: ranges[index] }));
const padded = values => [...Array(26 - values.length).fill(0), ...values];

const named = {
  kind: "full", robohashId: "8a3f61d2-77c4-4b19-a0e5-3c9d2b4f1e70", alias: "nibble-wrangler", ownerViewOfPrivate: false,
  refreshedAt: Date.now(), ranked: true, lifetimeRank: 7, rankedContributors: 212,
  lifetime: { search: "1100", validation: "382", total: "1482" }, last30Days: { search: "70", validation: "26", total: "96" },
  ranges: { validated: "1310", beingChecked: "92", underReview: "12", notAccepted: "6" },
  firstActiveYearMonth: 202611, recency: "this-week",
  weekly: weeks(padded([4, 18, 42, 66, 51, 88, 120, 96]), padded([6, 20, 44, 81, 63, 102, 140, 118])),
  finds: [
    { programLength: 6, program: "5F1A8C", outputLength: "64", candidateId: "6852231200669204480", semanticsRevision: "sem-v1", candidateRange: { startId: "6852231200669204480", endId: "6852231269388681216" }, currentWinner: false, sharedWithOthers: 4 },
    { programLength: 7, program: "2E9D04B", outputLength: "118", candidateId: "3359327929245859840", semanticsRevision: "sem-v1", candidateRange: { startId: "3359327929245859840", endId: "3359327998065336320" }, currentWinner: false, sharedWithOthers: 0 },
    { programLength: 9, program: "3A07F2C91", outputLength: "312", candidateId: "4181227938063974400", semanticsRevision: "sem-v1", candidateRange: { startId: "4181227938063974400", endId: "4181228006783451136" }, currentWinner: true, sharedWithOthers: 0 },
  ],
  currentWinnerCount: 1,
};
const unnamed = { ...named, robohashId: "e41b07c9-3d26-4f8a-9b15-62ac0d7e85f3", alias: null, lifetimeRank: 48, recency: "today",
  lifetime: { search: "211", validation: "40", total: "251" }, last30Days: { search: "211", validation: "40", total: "251" },
  ranges: { validated: "198", beingChecked: "31", underReview: "0", notAccepted: "2" }, firstActiveYearMonth: 202612,
  weekly: weeks(padded([63, 188]), padded([58, 173])), finds: [named.finds[1]], currentWinnerCount: 0 };
const owner = { ...named, robohashId: "0c9d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f", alias: "quiet-carry-flag", ownerViewOfPrivate: true, lifetimeRank: 23 };
const signedIn = robohashId => ({ state: "signed-in", robohashId });

export const PublicProfile = { render: () => <ContributorProfilePageView contributorProfile={{ state: "ready", robohashId: named.robohashId, profile: named }} account={{ state: "guest" }}/> };
export const UnnamedContributor = { render: () => <ContributorProfilePageView contributorProfile={{ state: "ready", robohashId: unnamed.robohashId, profile: unnamed }} account={{ state: "guest" }}/> };
export const PrivatePage = { render: () => <ContributorProfilePageView contributorProfile={{ state: "private", robohashId: "5b0e7c12-a4f9-4c3e-8d61-0f2b9e7a4c33" }} account={{ state: "guest" }}/> };
export const OwnerViewOfPrivate = { render: () => <ContributorProfilePageView contributorProfile={{ state: "ready", robohashId: owner.robohashId, profile: owner }} account={signedIn(owner.robohashId)}/> };
export const NewContributor = { render: () => <ContributorProfilePageView contributorProfile={{ state: "ready", robohashId: unnamed.robohashId, profile: {
  ...unnamed, ranked: false, lifetimeRank: 0, firstActiveYearMonth: null, recency: "none", lifetime: { search: "0", validation: "0", total: "0" },
  last30Days: { search: "0", validation: "0", total: "0" }, ranges: { validated: "0", beingChecked: "0", underReview: "0", notAccepted: "0" },
  weekly: weeks(padded([]), padded([])), finds: [] } }} account={{ state: "guest" }}/> };
export const Loading = { render: () => <ContributorProfilePageView contributorProfile={{ state: "loading" }}/> };
export const NotFound = { render: () => <ContributorProfilePageView contributorProfile={{ state: "not-found" }}/> };
export const NotReady = { render: () => <ContributorProfilePageView contributorProfile={{ state: "not-ready" }}/> };
export const LoadError = { render: () => <ContributorProfilePageView contributorProfile={{ state: "error", error: "This profile could not be loaded. Please try again." }}/> };

function PrivacyCard({ initiallyPrivate }) {
  const [account, setAccount] = React.useState({ state: "signed-in", robohashId: owner.robohashId, profilePrivate: initiallyPrivate });
  return <div className="page-container" style={{ paddingTop: 24 }}><ProfilePrivacySettingsView account={account}
    onSetProfilePrivate={async makePrivate => { setAccount(current => ({ ...current, profilePrivate: makePrivate })); return { ok: true }; }}/></div>;
}
export const AccountSettingPublic = { render: () => <PrivacyCard initiallyPrivate={false}/> };
export const AccountSettingPrivate = { render: () => <PrivacyCard initiallyPrivate={true}/> };
