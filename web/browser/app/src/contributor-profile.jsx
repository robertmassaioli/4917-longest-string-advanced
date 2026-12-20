import React from "react";
import { Link } from "react-router-dom";
import { MeshvatarAvatar } from "./meshvatar-avatar.jsx";
import { copyTextToClipboard } from "./controllers/error-diagnostic.js";

// Contributor profile pages (Proposal 045). Profiles are public by default; a
// private profile shows only the avatar and one sentence to everyone else.

export const PRIVATE_PROFILE_MESSAGE = "This contributor has asked to keep their profile private.";
const UNNAMED = "Unnamed contributor";
const DAY_MS = 86_400_000;
const RECENCY_LABEL = { today: "Active today", "this-week": "Active this week", "this-month": "Active this month", earlier: "Active earlier" };
const STATUSES = [
  { key: "validated", label: "Validated", className: "profile-status-validated" },
  { key: "beingChecked", label: "Being checked", className: "profile-status-checking" },
  { key: "underReview", label: "Under review", className: "profile-status-review" },
  { key: "notAccepted", label: "Not accepted", className: "profile-status-rejected" },
];

export function contributorProfilePath(robohashId) { return `/contributors/${robohashId}`; }

function formatCount(value) {
  try { return BigInt(value).toLocaleString(); } catch { return "—"; }
}
function weekLabel(day) {
  return new Date(day * DAY_MS).toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
}
function sinceLabel(yearMonth) {
  if (!yearMonth) return null;
  const date = new Date(Date.UTC(Math.floor(yearMonth / 100), yearMonth % 100 - 1, 1));
  return date.toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" });
}

/** Search engines should not index profiles; the API also sends X-Robots-Tag. */
function useNoIndex() {
  React.useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const meta = document.createElement("meta");
    meta.name = "robots";
    meta.content = "noindex, nofollow";
    document.head.appendChild(meta);
    return () => meta.remove();
  }, []);
}

function ProfileFrame({ crumb, children }) {
  return <div className="page-container route-page contributor-profile-page">
    <p className="profile-crumb"><Link to="/leaderboard">Leaderboard</Link> <span aria-hidden="true">›</span> <span>{crumb}</span></p>
    {children}
  </div>;
}

function CenteredState({ robohashId, title, children }) {
  return <section className="profile-centered" aria-live="polite">
    {robohashId && <MeshvatarAvatar seed={robohashId} className="profile-avatar profile-avatar-large"/>}
    <h1>{title}</h1>
    {children}
    <Link className="button button-quiet" to="/leaderboard">← Back to the leaderboard</Link>
  </section>;
}

function CopyLinkButton({ robohashId }) {
  const [copied, setCopied] = React.useState(false);
  const copy = async () => {
    const ok = await copyTextToClipboard(`${window.location.origin}${contributorProfilePath(robohashId)}`);
    setCopied(ok);
    if (ok) setTimeout(() => setCopied(false), 2000);
  };
  return <button className="button button-quiet profile-tool" type="button" onClick={() => void copy()}>
    <span aria-hidden="true">⧉</span> {copied ? "Link copied" : "Copy link"}
  </button>;
}

function StatCard({ label, value, detail, children }) {
  return <div className="profile-stat">
    <p className="profile-stat-label">{label}</p>
    <p className="profile-stat-value">{value}{children}</p>
    {detail && <p className="profile-stat-detail">{detail}</p>}
  </div>;
}

function RangeStatus({ ranges }) {
  const counts = STATUSES.map(status => ({ ...status, value: BigInt(ranges[status.key]) }));
  const total = counts.reduce((sum, status) => sum + status.value, 0n);
  const summary = counts.map(status => `${status.value.toLocaleString()} ${status.label.toLowerCase()}`).join(", ");
  return <section className="profile-section" aria-labelledby="profile-ranges-heading">
    <div className="profile-section-head"><h2 id="profile-ranges-heading">Ranges by status</h2><p>{total.toLocaleString()} submitted</p></div>
    {total > 0n
      ? <div className="profile-status-bar" role="img" aria-label={summary}>
        {counts.filter(status => status.value > 0n).map(status =>
          <span key={status.key} className={status.className} style={{ flexGrow: Number(status.value * 10_000n / total) || 1 }}/>)}
      </div>
      : <p className="profile-empty-note">No ranges have been submitted yet.</p>}
    <ul className="profile-status-legend">
      {counts.map(status => <li key={status.key}><span className={`profile-swatch ${status.className}`} aria-hidden="true"/>
        <span><strong>{status.value.toLocaleString()}</strong><small>{status.label}</small></span></li>)}
    </ul>
    <p className="profile-note"><strong>Only validated ranges earn credit.</strong></p>
  </section>;
}

function WeeklyActivity({ weekly }) {
  const [measure, setMeasure] = React.useState("credit");
  const values = weekly.map(week => measure === "credit" ? Math.max(0, Number(week.credit)) : week.ranges);
  const max = Math.max(1, ...values);
  const total = values.reduce((sum, value) => sum + value, 0);
  const active = values.filter(value => value > 0).length;
  const peakIndex = values.indexOf(Math.max(...values));
  const unit = measure === "credit" ? "credit" : "ranges";
  const middle = Math.floor(weekly.length / 2);
  return <section className="profile-section" aria-labelledby="profile-activity-heading">
    <div className="profile-section-head">
      <h2 id="profile-activity-heading">Weekly activity <small>· UTC, last {weekly.length} weeks</small></h2>
      <div className="profile-segmented" role="group" aria-label="Chart measure">
        <button type="button" aria-pressed={measure === "credit"} onClick={() => setMeasure("credit")}>Credit</button>
        <button type="button" aria-pressed={measure === "ranges"} onClick={() => setMeasure("ranges")}>Ranges</button>
      </div>
    </div>
    <div className={`profile-chart${measure === "ranges" ? " profile-chart-ranges" : ""}`} role="img" aria-label={`Weekly ${unit}, last ${weekly.length} weeks`}>
      <span className="profile-chart-max" aria-hidden="true">{max.toLocaleString()}</span>
      {weekly.map((week, index) => <span key={week.weekStartDay} className={`profile-chart-bar${values[index] ? "" : " is-zero"}`}
        style={{ height: `${values[index] ? Math.max(4, values[index] / max * 100) : 2}%` }}
        title={`Week of ${weekLabel(week.weekStartDay)}: ${values[index].toLocaleString()} ${unit}`}/>)}
    </div>
    <div className="profile-chart-axis" aria-hidden="true"><span>{weekLabel(weekly[0].weekStartDay)}</span><span>{weekLabel(weekly[middle].weekStartDay)}</span><span>{weekLabel(weekly.at(-1).weekStartDay)}</span></div>
    <p className="profile-chart-summary">{total
      ? `${total.toLocaleString()} ${unit} over ${active} active ${active === 1 ? "week" : "weeks"} in the last ${weekly.length}. Busiest: week of ${weekLabel(weekly[peakIndex].weekStartDay)} (${values[peakIndex].toLocaleString()}).`
      : `No ${unit} in the last ${weekly.length} weeks.`}</p>
    <details className="profile-table-toggle"><summary>Show as table</summary>
      <table className="profile-table"><thead><tr><th scope="col">Week starting (Mon, UTC)</th><th scope="col" className="numeric">{measure === "credit" ? "Credit" : "Ranges"}</th></tr></thead>
        <tbody>{weekly.map((week, index) => ({ week, value: values[index] })).filter(row => row.value).reverse()
          .map(({ week, value }) => <tr key={week.weekStartDay}><td>{weekLabel(week.weekStartDay)}</td><td className="numeric">{value.toLocaleString()}</td></tr>)}</tbody>
      </table>
    </details>
  </section>;
}

function Finds({ finds, currentWinnerCount, alias }) {
  return <section className="profile-section" aria-labelledby="profile-finds-heading">
    <div className="profile-section-head"><h2 id="profile-finds-heading">Finds</h2>
      <p>Best program per length{currentWinnerCount ? ` · ${currentWinnerCount} current ${currentWinnerCount === 1 ? "winner" : "winners"}` : ""}</p></div>
    {finds.length === 0 ? <p className="profile-empty-note">No validated programs have been found yet.</p> :
      <div className="table-wrap"><table className="profile-table profile-finds">
        <thead><tr><th scope="col" className="numeric">Length</th><th scope="col" className="numeric">Output</th><th scope="col">Program</th><th scope="col" className="profile-hide-narrow">Semantics</th><th scope="col">Status</th><th scope="col"><span className="visually-hidden">Emulator</span></th></tr></thead>
        <tbody>{finds.map(find => {
          const params = new URLSearchParams({ program: find.program, outputScore: find.outputLength, candidateId: find.candidateId,
            candidateRange: `${find.candidateRange.startId}–${find.candidateRange.endId}`, semanticsRevision: find.semanticsRevision,
            label: "Contributor profile", contributors: alias });
          return <tr key={find.programLength}>
            <td className="numeric">{find.programLength}</td>
            <td className="numeric">{formatCount(find.outputLength)}</td>
            <td><code>{find.program}</code></td>
            <td className="profile-hide-narrow">{find.semanticsRevision}</td>
            <td>{find.currentWinner ? <span className="profile-pill profile-pill-winner">★ Current winner</span>
              : find.sharedWithOthers ? <span className="profile-pill profile-pill-shared">Shared with {find.sharedWithOthers} {find.sharedWithOthers === 1 ? "other" : "others"}</span>
              : <span className="profile-pill">Personal best</span>}
              {find.currentWinner && find.sharedWithOthers > 0 && <small className="profile-shared-note">Shared with {find.sharedWithOthers}</small>}</td>
            <td><Link className="profile-run" to={`/emulator?${params}`} aria-label={`Run program ${find.program} in the emulator`}>Run <span aria-hidden="true">↗</span></Link></td>
          </tr>;
        })}</tbody>
      </table></div>}
  </section>;
}

export function ContributorProfileView({ profile, account }) {
  const name = profile.alias ?? UNNAMED;
  const isOwner = account?.state === "signed-in" && account.robohashId === profile.robohashId;
  const since = sinceLabel(profile.firstActiveYearMonth);
  const tool = profile.ownerViewOfPrivate
    ? <Link className="button button-quiet profile-tool" to="/account#profile-privacy-heading">Profile settings</Link>
    : <CopyLinkButton robohashId={profile.robohashId}/>;
  return <ProfileFrame crumb={name}>
    {profile.ownerViewOfPrivate && <div className="profile-banner" role="note"><span className="profile-banner-glyph" aria-hidden="true">◐</span>
      <p><strong>Your profile is private.</strong> Others see only your avatar and “{PRIVATE_PROFILE_MESSAGE}” <Link to="/account#profile-privacy-heading">Make it public in Account</Link></p></div>}
    <header className="profile-identity">
      <MeshvatarAvatar seed={profile.robohashId} className="profile-avatar"/>
      <div className="profile-identity-copy">
        <h1 className={profile.alias ? "" : "profile-unnamed"}>{name}</h1>
        <p className="profile-since">{since ? `Contributing since ${since}` : "No contributions yet"}
          {RECENCY_LABEL[profile.recency] && <> · <span className="profile-recency"><i aria-hidden="true"/>{RECENCY_LABEL[profile.recency]}</span></>}
          {isOwner && !profile.ownerViewOfPrivate && <> · <span className="profile-you">This is you</span></>}</p>
      </div>
      <div className="profile-tools">{tool}</div>
    </header>
    <div className="profile-stats">
      <StatCard label="Rank" value={profile.ranked ? `#${profile.lifetimeRank.toLocaleString()}` : "—"} detail={profile.ranked ? "By lifetime credit" : "Ranked after the first credit"}>
        {profile.ranked && <small> of {profile.rankedContributors.toLocaleString()}</small>}</StatCard>
      <StatCard label="Lifetime credit" value={formatCount(profile.lifetime.total)}
        detail={<>Search <strong>{formatCount(profile.lifetime.search)}</strong> · Validation <strong>{formatCount(profile.lifetime.validation)}</strong></>}/>
      <StatCard label="Last 30 days" value={formatCount(profile.last30Days.total)}
        detail={<>Search <strong>{formatCount(profile.last30Days.search)}</strong> · Validation <strong>{formatCount(profile.last30Days.validation)}</strong></>}/>
      <StatCard label="Ranges" value={formatCount(STATUSES.reduce((sum, status) => sum + BigInt(profile.ranges[status.key]), 0n).toString())} detail="submitted, all statuses"/>
    </div>
    <RangeStatus ranges={profile.ranges}/>
    <WeeklyActivity weekly={profile.weekly}/>
    <Finds finds={profile.finds} currentWinnerCount={profile.currentWinnerCount} alias={name}/>
    <p className="profile-footer"><span>As of {new Date(profile.refreshedAt).toLocaleString(undefined, { timeZone: "UTC", dateStyle: "medium", timeStyle: "short" })} UTC · matches the leaderboard snapshot</span>
      <span>Credit is earned by validated search and validation work.</span></p>
  </ProfileFrame>;
}

export function ContributorProfilePageView({ contributorProfile = { state: "loading" }, account, onRetry = () => {} }) {
  useNoIndex();
  const { state, robohashId, profile, error } = contributorProfile;
  if (state === "ready" && profile) return <ContributorProfileView profile={profile} account={account}/>;
  if (state === "private") return <ProfileFrame crumb="Contributor">
    <CenteredState robohashId={robohashId} title={PRIVATE_PROFILE_MESSAGE}/>
  </ProfileFrame>;
  if (state === "not-found") return <ProfileFrame crumb="Contributor">
    <CenteredState title="This profile does not exist"><p>Check the link, or find the contributor on the leaderboard.</p></CenteredState>
  </ProfileFrame>;
  if (state === "not-ready") return <ProfileFrame crumb="Contributor">
    <CenteredState title="Profiles are being prepared"><p>The latest contribution snapshot is still being built. This usually takes about a minute.</p>
      <button className="button button-primary" type="button" onClick={onRetry}>Try again</button></CenteredState>
  </ProfileFrame>;
  if (state === "error") return <ProfileFrame crumb="Contributor">
    <CenteredState title="This profile could not be loaded"><p role="alert">{error}</p>
      <button className="button button-primary" type="button" onClick={onRetry}>Try again</button></CenteredState>
  </ProfileFrame>;
  return <ProfileFrame crumb="Contributor"><p className="profile-loading" role="status">Loading profile…</p></ProfileFrame>;
}

/** The privacy card on /account, beside the alias settings. */
export function ProfilePrivacySettingsView({ account, onSetProfilePrivate = async () => ({ ok: false, error: "Profile settings are unavailable." }) }) {
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState("");
  const isPrivate = account.profilePrivate === true;
  const change = async event => {
    setSaving(true); setError("");
    const result = await onSetProfilePrivate(event.target.checked);
    setSaving(false);
    if (!result?.ok) setError(result?.error || "Could not save your profile setting. Please try again.");
  };
  return <section className="account-card profile-privacy-settings" aria-labelledby="profile-privacy-heading">
    <div><p className="eyebrow">CONTRIBUTION PROFILE</p><h3 id="profile-privacy-heading">Who can see your profile</h3>
      <p>Anyone can see your profile unless you keep it private. {account.robohashId && <Link to={contributorProfilePath(account.robohashId)}>View my profile</Link>}</p></div>
    <label className="profile-toggle">
      <input type="checkbox" checked={isPrivate} disabled={saving} onChange={event => void change(event)}/>
      <span className="profile-switch" aria-hidden="true"/>
      <span><strong>Keep my profile private</strong><small>Others will see only your avatar and a short message. You can change this at any time, and it takes effect immediately.</small></span>
    </label>
    <p className="profile-privacy-state" role="status">{saving ? "Saving…" : isPrivate
      ? <><strong>Your profile is private.</strong> Others see only your avatar and a short message.</>
      : <><strong>Your profile is public.</strong> Anyone with the link can see it.</>}</p>
    {error && <p className="alias-settings-error" role="alert">{error}</p>}
    <div className="profile-privacy-lists">
      <div><h4>A public profile shows</h4><ul><li>Your alias and avatar</li><li>Rank, and credit for all time and the last 30 days</li><li>Ranges submitted, by status</li><li>Weekly activity (UTC) for 26 weeks</li><li>Your best program per length</li><li>The month you started, and roughly when you were last active</li></ul></div>
      <div><h4>It never shows</h4><ul><li>Email, name, or how you sign in</li><li>Reliability, trust or role</li><li>Individual ranges, or why one was not accepted</li><li>Exact times, your devices, or run settings</li><li>Who else shared a find</li></ul></div>
    </div>
    <p className="profile-privacy-note">Your alias and this setting are independent. Changing or removing your alias does not change whether your profile is public.</p>
  </section>;
}
