import React from "react";
import { Link, NavLink, useLocation } from "react-router-dom";

const CAPABILITIES = [
  ["accounts.grant_admin", "Grant administrator role"],
  ["accounts.manage_admin_capabilities", "Manage admin capabilities"],
  ["accounts.set_trusted", "Set trusted status"],
  ["campaign.block_candidates", "Block candidate access"],
  ["campaign.manage", "Manage campaign dispatch"],
  ["campaign.reset", "Reset campaign"],
  ["validation.read", "Read validation status"],
  ["admin.audit.read", "Read audit history"],
];

export async function loadAdminOverview() {
  const response = await fetch("/api/admin/overview", { credentials: "same-origin", cache: "no-store" });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body?.error || `Server returned ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return body;
}

async function adminRequest(url, init = {}) {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init,
    headers: { "Content-Type": "application/json", ...init.headers } });
  const body = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(body?.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return body;
}

function useAdminRequest() {
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState("");
  const [status, setStatus] = React.useState("");
  const run = React.useCallback(async (operation, successMessage) => {
    setPending(true); setError(""); setStatus("");
    try {
      const value = await operation();
      setStatus(successMessage);
      return value;
    } catch (problem) {
      setError(problem?.status === 403 ? "You do not have permission to do that." : problem?.message || "The request failed. Try again.");
      return undefined;
    } finally { setPending(false); }
  }, []);
  return { pending, error, status, run, setError, setStatus };
}

function adminRobohashUrl(robohashId) {
  return `https://robohash.org/${encodeURIComponent(robohashId)}.png?size=80x80`;
}

function auditActionLabel(event) {
  const value = event.newValue;
  switch (event.action) {
    case "role.changed": return value === "administrator" ? "Granted administrator access" : "Removed administrator access";
    case "trust.changed": return value === "trusted" ? "Marked trusted contributor" : "Revoked trusted status";
    case "candidate_access.changed": return value === "blocked" ? "Blocked future candidate assignments" : "Restored candidate access";
    case "capabilities.changed": return "Updated administrator permissions";
    case "authorization.bootstrapped": return "Provisioned account permissions";
    default: return "Updated account";
  }
}

function auditChangeDetail(event) {
  if (event.action === "authorization.bootstrapped") {
    const describe = snapshot => {
      if (!snapshot || typeof snapshot !== "object") return "Unknown permissions";
      const role = snapshot.role === "administrator" ? "Administrator" : "User";
      const count = Array.isArray(snapshot.capabilities) ? snapshot.capabilities.length : 0;
      return `${role} · ${count} ${count === 1 ? "permission" : "permissions"}`;
    };
    return `${describe(event.oldValue)} → ${describe(event.newValue)}`;
  }
  if (event.action === "capabilities.changed") {
    const previous = new Set(Array.isArray(event.oldValue) ? event.oldValue : []);
    const current = new Set(Array.isArray(event.newValue) ? event.newValue : []);
    const label = capability => CAPABILITIES.find(([key]) => key === capability)?.[1] || capability;
    const added = [...current].filter(capability => !previous.has(capability)).map(label);
    const removed = [...previous].filter(capability => !current.has(capability)).map(label);
    return [added.length ? `Added: ${added.join(", ")}` : "", removed.length ? `Removed: ${removed.join(", ")}` : ""]
      .filter(Boolean).join(" · ") || `${current.size} administrator permissions unchanged`;
  }
  if (event.oldValue == null || event.newValue == null) return "";
  const describe = value => typeof value === "object" ? JSON.stringify(value) : String(value);
  return `${describe(event.oldValue)} → ${describe(event.newValue)}`;
}

function shortAccountId(accountId) {
  return typeof accountId === "string" ? `${accountId.slice(0, 8)}…${accountId.slice(-4)}` : "Unknown account";
}

function AdminFrame({ overview, children }) {
  const location = useLocation();
  const allowed = overview?.principal?.role === "administrator";
  if (!allowed) return <section className="page-container route-page admin-page"><p className="eyebrow">ADMINISTRATION</p><h1>Access unavailable</h1><p role="status">This account does not have administrator access.</p><Link className="button button-quiet" to="/">Return to campaign</Link></section>;
  const active = location.pathname.endsWith("trust-review") ? "trust" : "campaign";
  return <section className="page-container route-page admin-page">
    <header className="admin-heading"><div><p className="eyebrow">ADMINISTRATION</p><h1>{active === "trust" ? "Trust & review" : "Campaign operations"}</h1><p>Manage dispatch, review contributor evidence, and apply account controls.</p></div><span className="admin-role-badge">Administrator</span></header>
    <nav className="admin-tabs" aria-label="Administration screens">
      <NavLink to="/admin/campaign-operations">Campaign operations</NavLink>
      <NavLink to="/admin/trust-review">Trust &amp; review</NavLink>
    </nav>
    {children}
  </section>;
}

function Metric({ label, value, hint }) {
  return <article className="admin-metric"><span>{label}</span><strong>{value ?? "—"}</strong>{hint && <small>{hint}</small>}</article>;
}

function CampaignOperations({ overview, refresh }) {
  const campaigns = Array.isArray(overview?.campaigns) ? overview.campaigns : [];
  const [selectedId, setSelectedId] = React.useState(campaigns[0]?.campaignId || "");
  const campaign = campaigns.find(item => item.campaignId === selectedId) || campaigns[0];
  const capabilities = new Set(overview?.principal?.capabilities || []);
  const campaignOperationsSupported = overview?.campaignOperationsSupported === true;
  const api = useAdminRequest();
  const [reason, setReason] = React.useState("");
  const [preview, setPreview] = React.useState(null);
  const [resetConfirmation, setResetConfirmation] = React.useState("");
  const [resetReason, setResetReason] = React.useState("");
  const allowed = capability => capabilities.has(capability);
  const campaignId = campaign?.campaignId;
  const sendDispatch = async paused => {
    if (!campaignId || !reason.trim()) return;
    await api.run(() => adminRequest(`/api/admin/campaigns/${encodeURIComponent(campaignId)}/dispatch`, { method: "POST", body: JSON.stringify({ paused, reason: reason.trim() }) }), paused ? "Dispatch paused." : "Dispatch resumed.");
    await refresh();
  };
  const requestPreview = async () => {
    if (!campaignId || !resetReason.trim()) return;
    const result = await api.run(() => adminRequest(`/api/admin/campaigns/${encodeURIComponent(campaignId)}/reset/preview`, { method: "POST", body: JSON.stringify({ reason: resetReason.trim() }) }), "Reset preview loaded. Review every count before continuing.");
    if (result) { setPreview(result); setResetConfirmation(""); }
  };
  const executeReset = async () => {
    if (!campaignId || !preview?.previewId || !resetReason.trim() || resetConfirmation !== (campaign?.name || campaignId)) return;
    const result = await api.run(() => adminRequest(`/api/admin/campaigns/${encodeURIComponent(campaignId)}/reset`, { method: "POST", body: JSON.stringify({ previewId: preview.previewId, confirmation: resetConfirmation, reason: resetReason.trim() }) }), "Campaign reset completed.");
    if (result) { setPreview(null); setResetConfirmation(""); await refresh(); }
  };
  return <AdminFrame overview={overview}>
    {campaign ? <>
      <div className="admin-campaign-select"><label className="field">Campaign<select value={campaignId} onChange={event => { setSelectedId(event.target.value); setPreview(null); }} aria-label="Select campaign">{campaigns.map(item => <option key={item.campaignId} value={item.campaignId}>{item.name || item.campaignId}</option>)}</select></label><p><span>{campaign.status || "Status unavailable"}</span><code>{campaign.campaignId}</code></p></div>
      <div className="admin-metrics"><Metric label="Generation" value={campaign.generation}/><Metric label="Candidate length" value={campaign.length ? `${campaign.length} nibbles` : "—"}/><Metric label="Active leases" value={campaign.activeLeases ?? "—"}/><Metric label="Pending reviews" value={campaign.pendingReviews ?? "—"}/></div>
      <div className="admin-grid">
        <section className="admin-card"><p className="eyebrow">DISPATCH</p><h2>Campaign availability</h2><p>Pause dispatch to stop new candidate assignments. Existing leases remain active unless the service reports otherwise.</p><div className="admin-inline-meta"><span>Current state</span><strong>{campaign.status || "Unknown"}</strong></div>
          {allowed("campaign.manage") ? campaignOperationsSupported ? <><label className="field">Reason for this change<input value={reason} onChange={event => setReason(event.target.value)} maxLength={500} required placeholder="Add an operational reason"/></label><div className="admin-actions"><button className="button button-secondary" disabled={api.pending || !reason.trim()} onClick={() => void sendDispatch(true)}>Pause dispatch</button><button className="button button-quiet" disabled={api.pending || !reason.trim()} onClick={() => void sendDispatch(false)}>Resume dispatch</button></div></> : <p className="admin-muted" role="status">Dispatch controls are unavailable until campaign lifecycle operations are implemented by the service.</p> : <p className="admin-muted">Your account does not have campaign.manage.</p>}
        </section>
        <section className="admin-card"><p className="eyebrow">SERVICE HEALTH</p><h2>Validation and workers</h2><p>Service health is informational and does not certify that campaign work is complete or independently verified.</p><div className="health-list">{Object.entries(campaign.serviceHealth || {}).map(([name, health]) => <div key={name}><span>{name}</span><strong>{typeof health === "string" ? health : health?.status || "Unknown"}</strong>{health?.checkedAt && <small>{new Date(health.checkedAt).toLocaleString()}</small>}</div>)}{!Object.keys(campaign.serviceHealth || {}).length && <p className="admin-muted">Health information is not available from this service.</p>}</div>{allowed("validation.read") && <p className="admin-muted">Pending validation: {campaign.pendingReviews ?? "not reported"}</p>}</section>
      </div>
      <section className="admin-card admin-danger-zone"><p className="eyebrow">DANGER ZONE</p><h2>Reset campaign results</h2><p>A reset clears campaign results and progress, then starts a new generation. Accounts, sessions, trust decisions, roles, and audit history are retained. A reset preview from the service is required before execution.</p>
        {allowed("campaign.reset") ? campaignOperationsSupported ? <><label className="field">Reason for reset<input value={resetReason} onChange={event => setResetReason(event.target.value)} maxLength={500} placeholder="Explain why this campaign must be reset"/></label><button className="button button-stop" disabled={api.pending || !resetReason.trim()} onClick={() => void requestPreview()}>Preview reset</button>
          {preview && <div className="reset-preview"><h3>Review reset preview</h3><p>{preview.summary || "The server returned this reset preview."}</p>{Array.isArray(preview.counts) ? <ul>{preview.counts.map(count => <li key={count.category}><span>{count.category}</span><strong>{count.count}</strong></li>)}</ul> : <pre>{JSON.stringify(preview.counts || preview.records || {}, null, 2)}</pre>}<p>Retained: {Array.isArray(preview.retained) ? preview.retained.join(", ") : preview.retained || "The server will report retained records."}</p><label className="field">Type <strong>{campaign.name || campaignId}</strong> to confirm<input value={resetConfirmation} onChange={event => setResetConfirmation(event.target.value)} autoComplete="off"/></label><button className="button button-stop" disabled={api.pending || resetConfirmation !== (campaign.name || campaignId)} onClick={() => void executeReset()}>Execute campaign reset</button></div>}</> : <p className="admin-muted" role="status">Reset controls are unavailable until campaign reset and its preview safeguards are implemented by the service.</p> : <p className="admin-muted">Your account does not have campaign.reset.</p>}
      </section>
    </> : <div className="table-state">No campaigns are available to administer.</div>}
    {(api.error || api.status) && <div className={api.error ? "admin-feedback error" : "admin-feedback"} role={api.error ? "alert" : "status"} aria-live="polite">{api.error || api.status}</div>}
  </AdminFrame>;
}

function TrustReview({ overview }) {
  const capabilities = new Set(overview?.principal?.capabilities || []);
  const api = useAdminRequest();
  const [query, setQuery] = React.useState("");
  const [accounts, setAccounts] = React.useState([]);
  const [nextCursor, setNextCursor] = React.useState("");
  const [selected, setSelected] = React.useState(null);
  const [reason, setReason] = React.useState("");
  const [loading, setLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState("");
  const [auditEvents, setAuditEvents] = React.useState([]);
  const search = React.useCallback(async (value, cursor = "", append = false) => {
    setLoading(true); setLoadError("");
    try {
      const params = new URLSearchParams({ query: value, limit: "50" });
      if (cursor) params.set("cursor", cursor);
      const body = await adminRequest(`/api/admin/accounts?${params}`);
      const items = Array.isArray(body?.items) ? body.items : [];
      setAccounts(previous => append ? [...previous, ...items] : items);
      setNextCursor(typeof body?.nextCursor === "string" ? body.nextCursor : "");
      setSelected(current => append ? current : current ? items.find(item => item.accountId === current.accountId) || null : null);
    } catch (error) { setLoadError(error?.status === 403 ? "You do not have permission to view account administration." : error.message || "Accounts could not be loaded."); }
    finally { setLoading(false); }
  }, []);
  React.useEffect(() => { void search(""); }, [search]);
  React.useEffect(() => {
    let active = true;
    if (!selected || !capabilities.has("admin.audit.read")) { setAuditEvents([]); return () => { active = false; }; }
    const params = new URLSearchParams({ targetAccountId: selected.accountId, limit: "200" });
    void adminRequest(`/api/admin/audit?${params}`).then(body => { if (active) setAuditEvents(Array.isArray(body?.items) ? body.items : []); })
      .catch(() => { if (active) setAuditEvents([]); });
    return () => { active = false; };
  }, [selected?.accountId, selected?.authorizationVersion, capabilities.has("admin.audit.read")]);
  const change = async (field, value) => {
    if (!selected || !reason.trim()) return;
    const accountName = selected.email || selected.accountId;
    const description = field === "trustStatus"
      ? `${value === "trusted" ? "Mark" : "Remove trusted status for"} ${accountName} ${value === "trusted" ? "as a trusted contributor" : ""}`.trim()
      : `Apply ${field} change to ${accountName}`;
    const trustNote = field === "trustStatus"
      ? "\n\nThis records trusted-contributor status. It does not bypass review checks in this service yet."
      : "";
    const confirmation = window.confirm(`${description}?${trustNote}\n\nReason: ${reason.trim()}`);
    if (!confirmation) return;
    const body = { [field]: value, expectedVersion: selected.authorizationVersion, reason: reason.trim() };
    const updated = await api.run(() => adminRequest(`/api/admin/accounts/${encodeURIComponent(selected.accountId)}`, { method: "PATCH", body: JSON.stringify(body) }), "Account updated; the displayed values are from the saved response.");
    if (updated) {
      const next = { ...(updated.account || updated), email: updated.email || selected.email };
      setAccounts(items => items.map(item => item.accountId === selected.accountId ? next : item));
      setSelected(next); setReason("");
    }
  };
  const can = capability => capabilities.has(capability);
  const value = key => selected?.[key];
  return <AdminFrame overview={overview}>
    <section className="admin-review-summary"><div><p className="eyebrow">REVIEW QUEUE</p><h2>Contributor evidence and account controls</h2><p>Use evidence and discrepancy history to inform trust decisions. Volume alone is not enough to designate a contributor as trusted.</p></div><div className="review-stat"><strong>{overview?.review?.pending ?? "—"}</strong><span>pending reviews</span></div></section>
      <div className="admin-review-layout"><section className="admin-card admin-account-list"><label className="field">Find an account<input value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter") void search(query); }} placeholder="Search by email or account ID"/><small>Search results are returned by the administrator API.</small></label><button className="button button-quiet" disabled={loading} onClick={() => void search(query)}>{loading ? "Searching…" : "Search accounts"}</button>{loadError && <p role="alert" className="inline-error">{loadError}</p>}
      {accounts.length ? <div className="admin-account-rows" aria-label="Accounts">{accounts.map(account => <button type="button" className={`admin-account-row${selected?.accountId === account.accountId ? " selected" : ""}`} key={account.accountId} onClick={() => { setSelected(account); setReason(""); }}>
        {account.robohashId ? <img className="admin-account-avatar" src={adminRobohashUrl(account.robohashId)} alt="" aria-hidden="true" loading="lazy" decoding="async" referrerPolicy="no-referrer"/> : <span className="admin-account-avatar admin-account-avatar-fallback" aria-hidden="true">49</span>}
        <span className="admin-account-row-copy"><strong>{account.email || account.accountId}</strong><span>{account.role || "user"} · {account.trustStatus || "untrusted"}</span><code>{account.accountId}</code></span>
      </button>)}</div> : !loading && !loadError && <p className="admin-muted">No matching accounts.</p>}{nextCursor && <button className="button button-quiet" disabled={loading} onClick={() => void search(query, nextCursor, true)}>{loading ? "Loading…" : "Load more accounts"}</button>}</section>
      <section className="admin-card admin-account-detail">{selected ? <><p className="eyebrow">ACCOUNT DETAILS</p><h2>{selected.email || selected.accountId}</h2>{selected.email && <p className="admin-account-email">Verified email: <strong>{selected.email}</strong></p>}<p className="admin-account-id">Account ID: <code>{selected.accountId}</code></p><label className="field">Reason for this account change<input value={reason} onChange={event => setReason(event.target.value)} maxLength={500} placeholder="Required before changing trust status, role, or access"/></label><div className="admin-detail-sections">
        <section><h3>Role &amp; capabilities</h3><p>Role controls access to Administration. Capabilities authorize individual operations.</p><div className="admin-current-values"><span>Role</span><strong>{value("role") || "user"}</strong></div>{can("accounts.grant_admin") && <div className="admin-actions"><button className="button button-quiet" disabled={api.pending || !reason.trim()} onClick={() => void change("role", value("role") === "administrator" ? "user" : "administrator")}>{value("role") === "administrator" ? "Remove administrator role" : "Make administrator"}</button></div>}
          {can("accounts.manage_admin_capabilities") && <fieldset className="capability-fieldset"><legend>Administrator capabilities</legend>{CAPABILITIES.map(([key, label]) => <label key={key}><input type="checkbox" checked={(value("capabilities") || []).includes(key)} disabled={api.pending || !reason.trim()} onChange={event => { const next = new Set(value("capabilities") || []); event.target.checked ? next.add(key) : next.delete(key); void change("capabilities", [...next]); }}/><span>{label}</span></label>)}</fieldset>}
        </section>
        <section><h3>Submission checking</h3><div className="admin-current-values"><span>Checking status</span><strong>{value("trustStatus") === "trusted" ? "Trusted contributor" : "Standard review"}</strong></div>{value("trustChangedAt") && <p className="admin-muted">Status changed {new Date(value("trustChangedAt")).toLocaleString()}{value("trustReason") ? ` · ${value("trustReason")}` : ""}</p>}<p>Marking this account trusted records the status and audit reason. It does not bypass review checks in this service yet.</p>{can("accounts.set_trusted") && <button className="button button-secondary" disabled={api.pending || !reason.trim()} onClick={() => void change("trustStatus", value("trustStatus") === "trusted" ? "untrusted" : "trusted")}>{value("trustStatus") === "trusted" ? "Revoke trusted status" : "Mark trusted contributor"}</button>}</section>
        <section><h3>Candidate access</h3><div className="admin-current-values"><span>Future assignments</span><strong>{value("candidateAccess") || "allowed"}</strong></div><p>Blocking prevents future assignments. Existing receipts and contribution history are not erased.</p>{can("campaign.block_candidates") && <button className="button button-quiet" disabled={api.pending || !reason.trim()} onClick={() => void change("candidateAccess", value("candidateAccess") === "blocked" ? "allowed" : "blocked")}>{value("candidateAccess") === "blocked" ? "Allow future candidates" : "Block future candidates"}</button>}</section>
        <section className="admin-audit-panel"><header className="admin-audit-heading"><div><p className="eyebrow">ACCOUNT HISTORY</p><h3>Activity &amp; audit</h3><p>Who changed this account, what they changed, and why.</p></div>{can("admin.audit.read") && <span className="admin-audit-count">{auditEvents.length} {auditEvents.length === 1 ? "entry" : "entries"}</span>}</header>{can("admin.audit.read") ? auditEvents.length ? <ol className="admin-audit-list">{auditEvents.map(event => {
          const actor = event.actor || {};
          const actorLabel = actor.email || shortAccountId(event.actorAccountId);
          const detail = auditChangeDetail(event);
          return <li className="admin-audit-entry" key={event.eventId}>
            <img className="admin-audit-avatar" src={adminRobohashUrl(actor.robohashId || event.actorAccountId)} alt="" aria-hidden="true" loading="lazy" decoding="async" referrerPolicy="no-referrer"/>
            <div className="admin-audit-copy"><div className="admin-audit-topline"><strong>{auditActionLabel(event)}</strong><time dateTime={event.createdAt}>{new Date(event.createdAt).toLocaleString()}</time></div><p className="admin-audit-actor">by <span>{actorLabel}</span>{actor.role ? ` · ${actor.role}` : ""}</p>{detail && <p className="admin-audit-change">{detail}</p>}<p className="admin-audit-reason">{event.reason || "No reason recorded."}</p><details className="admin-audit-technical"><summary>Technical details</summary><code>Actor {event.actorAccountId} · Request {event.requestId}</code></details></div>
          </li>;
        })}</ol> : <p className="admin-muted">No recorded administrator changes for this account.</p> : <p className="admin-muted">Your account does not have admin.audit.read.</p>}</section>
      </div></> : <div className="admin-detail-empty"><p className="eyebrow">SELECT AN ACCOUNT</p><h2>Review details</h2><p>Choose an account to inspect its role, trust state, candidate access, and available administrative actions.</p></div>}
      </section></div>
    {(api.error || api.status) && <div className={api.error ? "admin-feedback error" : "admin-feedback"} role={api.error ? "alert" : "status"} aria-live="polite">{api.error || api.status}</div>}
  </AdminFrame>;
}

export function AdminPageView({ overview, refresh }) {
  const location = useLocation();
  return location.pathname.endsWith("trust-review")
    ? <TrustReview overview={overview}/>
    : <CampaignOperations overview={overview} refresh={refresh}/>;
}
