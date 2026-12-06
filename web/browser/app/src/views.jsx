import React from "react";

export function AppShell({ account, onSignIn, onSignOut, children }) {
  return <div className="site-shell" data-account-state={account?.state ?? "loading"}>
    <header className="topbar">
      <a className="brand" href="#top" aria-label="4917 volunteer search home"><span className="brand-mark">49</span><span>Search volunteers</span></a>
      <nav aria-label="Main navigation"><a href="#how-it-works">How it works</a><a href="#leaderboard">Leaderboard</a></nav>
      <div className="account-nav">
        {account?.state === "signed-in" ? <><span className="signed-in-label">Signed in</span><button className="button button-quiet" onClick={onSignOut}>Sign out</button></> :
          <button className="button button-quiet" onClick={onSignIn}>Sign in / create account</button>}
      </div>
    </header>
    <main id="top">{children}</main>
    <footer className="footer"><span>4917 volunteer search</span><span>Work stays in your browser until a complete unit is ready to submit.</span></footer>
  </div>;
}

export function LandingView({ progressLabel = "Progress data is not available yet.", accountState = "guest", onGetStarted = () => {} }) {
  return <section className="hero-section">
    <div className="hero-copy">
      <p className="eyebrow"><span className="status-dot" /> OPEN COMPUTE CAMPAIGN</p>
      <h1>Help search for the <span>longest-running</span> program.</h1>
      <p className="hero-lede">There is one shared search campaign. The server chooses a seven-nibble prefix and assigns your browser a range across the remaining nine nibbles to search.</p>
      <div className="hero-actions"><button className="button button-primary button-large" onClick={onGetStarted}>{accountState === "signed-in" ? "Volunteer my browser" : "Create an account to volunteer"} <span aria-hidden="true">↗</span></button><a className="text-link" href="#how-it-works">See how it works</a></div>
      <p className="guest-note">An account is required to reserve a search range. Nothing runs until you choose to start.</p>
    </div>
    <div className="hero-card" aria-label="Campaign overview">
      <div className="card-topline"><span>SEARCH STATUS</span><span className="live-pill"><i /> LIVE</span></div>
      <div className="program-art" aria-hidden="true"><div className="program-grid"><span>8</span><span>F</span><span>3</span><span>B</span><span>1</span><span>7</span><span>C</span><span>2</span><span>9</span><span>A</span><span>4</span><span>E</span></div><div className="orbit orbit-one"/><div className="orbit orbit-two"/><div className="orbit-core">4917</div></div>
      <div className="hero-stats"><div><strong>1</strong><span>shared campaign</span></div><div><strong>7 + 9</strong><span>server prefix + browser search</span></div></div>
      <p className="progress-note">{progressLabel}</p>
    </div>
  </section>;
}

export function HowItWorksView() {
  return <section id="how-it-works" className="how-section">
    <div className="section-heading"><p className="eyebrow">A SMALL, CLEAR COMMITMENT</p><h2>Three steps. Your device stays in control.</h2></div>
    <div className="steps-grid">
      {[{ number: "01", title: "Create an account", copy: "Sign in with Google or GitHub so your search ranges and individual results are credited to you." },
        { number: "02", title: "Check your device", copy: "Run a bounded test and choose a candidate count, time limit, or manual stop condition." },
        { number: "03", title: "Search your range", copy: "The server picks the first seven nibbles. Your browser iterates its assigned range across the remaining nine; candidate programs can have different lengths." }]
        .map(step => <article className="step-card" key={step.number}><span>{step.number}</span><h3>{step.title}</h3><p>{step.copy}</p></article>)}
    </div>
    <p className="battery-note"><span aria-hidden="true">↗</span> Search uses local computing power and may increase battery use, heat, and fan activity.</p>
  </section>;
}

export function DeviceCheckView({ state = "idle", result = null, error = "", onCheck = () => {}, onCancel = () => {} }) {
  const checking = state === "checking";
  return <section className={`device-card state-${state}`} aria-labelledby="device-heading">
    <div className="device-copy"><p className="eyebrow">OPTIONAL DEVICE CHECK</p><h2 id="device-heading">See how your browser performs</h2>
      <p>The test searches a fixed, small sample with the exact evaluator. It does not create a run or reserve campaign work.</p>
      {state === "error" && <p className="inline-error" role="alert">{error || "The device check could not complete."}</p>}
      {checking && <p className="inline-status" role="status">Checking WebAssembly and WebGPU, then timing a short sample…</p>}
      {state === "complete" && result && <div className="calibration-results" role="status">
        <div><span>CPU (WASM)</span><strong>{result.cpu?.rate ? `${result.cpu.rate.toLocaleString()} candidates/s` : "Unavailable"}</strong></div>
        <div><span>WebGPU</span><strong>{result.gpu?.rate ? `${result.gpu.rate.toLocaleString()} candidates/s` : result.gpu?.reason || "Unavailable"}</strong></div>
        <p>Measured on this device. A longer run may perform differently.</p>
      </div>}
    </div>
    <div className="device-actions">{checking ? <button className="button button-secondary" onClick={onCancel}>Cancel check</button> :
      <button className="button button-secondary" onClick={onCheck}>{state === "complete" ? "Run check again" : "Check my device"}</button>}
      <span>About 5–10 seconds · no sign-in</span></div>
  </section>;
}

export function AccountView({ state = "guest", error = "", processedRanges = null, maxProgramLength = null, onSignOut = () => {} }) {
  if (state === "loading") return <section className="account-card"><p className="eyebrow">YOUR ACCOUNT</p><p id="account-status" role="status">Checking sign-in…</p></section>;
  if (state === "signed-in") return <section className="account-card account-signed"><div className="account-overview"><p className="eyebrow">YOUR ACCOUNT</p><h3>Individual contribution</h3><p id="account-status" role="status">{processedRanges === null && maxProgramLength === null ? "Your account is signed in. Individual search stats are not available yet." : "Your accepted search results are credited to this account."}</p><div className="account-metrics" aria-label="Your search results">
    <div><strong>{processedRanges === null ? "—" : processedRanges.toLocaleString()}</strong><span>candidate ranges processed</span></div>
    <div><strong>{maxProgramLength === null ? "—" : `${maxProgramLength} nibbles`}</strong><span>longest program found</span></div>
  </div></div><form id="account-logout" action="/api/account/logout" method="post" onSubmit={event => { event.preventDefault(); onSignOut(); }}><button className="button button-quiet" type="submit">Sign out</button></form></section>;
  if (state === "unavailable") return <section className="account-card"><div><p className="eyebrow">ACCOUNT REQUIRED</p><h3>Sign-in status unavailable</h3><p id="account-status" role="status">{error || "Account status is temporarily unavailable."} You need an account to participate.</p></div></section>;
  return <section className="account-card"><div><p className="eyebrow">ACCOUNT REQUIRED</p><h3>Create an account to participate</h3><p id="account-status" role="status">You need to sign in before your browser can reserve candidate ranges.</p><p>Your processed ranges and longest finds will be tracked on your account.</p></div>
    <div id="account-sign-in" className="provider-actions"><form action="/api/account/google/start" method="post"><button className="button button-light" type="submit">Continue with Google</button></form><form action="/api/account/github/start" method="post"><button className="button button-dark" type="submit">Continue with GitHub</button></form></div>
  </section>;
}

export function SolveSetupView({ campaignState = "loading", accountState = "guest", onStart = () => {} }) {
  const accountRequired = accountState !== "signed-in";
  return <section id="volunteer" className="solve-section" aria-labelledby="solve-heading">
    <div className="section-heading solve-heading"><div><p className="eyebrow">YOUR CONTRIBUTION</p><h2 id="solve-heading">Set a limit and start solving</h2></div><span className="guest-badge">Account required</span></div>
    {campaignState === "unavailable" && <p className="inline-error" role="alert">Campaign settings are unavailable. Please try again later.</p>}
    {campaignState === "empty" && <p className="empty-state">No campaigns are open right now.</p>}
    <div className="setup-card">
      <div className="setup-grid">
        <div className="campaign-summary field-wide" aria-label="Campaign details"><span className="campaign-mark" aria-hidden="true">16</span><div><strong>Longest-program search</strong><p>One campaign · server-selected 7-nibble prefix · browser searches assigned ranges across the remaining 9 nibbles.</p><small>Each range may contain programs with different lengths. You do not choose a length.</small></div></div>
        <label className="field field-wide visually-hidden" id="solve-length-label" aria-hidden="true">Campaign<select id="solve-length" defaultValue=""><option value="">Loading campaign…</option></select><small id="solve-length-help">Campaign selected by server.</small></label>
        <label className="field">Stop condition <select id="solve-mode" defaultValue="count"><option value="count">After a candidate count</option><option value="duration">After a duration</option><option value="deadline">At a local deadline</option><option value="manual">When I stop</option></select></label>
        <label className="field" id="solve-count-label">Candidate count <input id="solve-count" type="number" min="1" max="65536" step="1" defaultValue="100"/><small>Maximum work reserved for this run.</small></label>
        <label className="field" id="solve-allowance-label" hidden>Candidate allowance <input id="solve-allowance" type="text" inputMode="numeric" defaultValue="256"/></label>
        <label className="field" id="solve-duration-label" hidden>Elapsed time (minutes) <input id="solve-duration" type="number" min="1" step="1" defaultValue="10"/></label>
        <div className="field field-wide" id="solve-deadline-fields" hidden><div className="setup-grid deadline-grid"><label className="field">Local date<input id="solve-deadline-date" type="date"/></label><label className="field">Local time<input id="solve-deadline-time" type="time" step="60"/></label><label className="field">IANA time zone<input id="solve-time-zone" type="text" autoComplete="off"/></label><label className="field" id="solve-offset-label" hidden>Repeated time offset<select id="solve-offset"/></label></div><pre id="solve-deadline-preview" className="deadline-preview" aria-live="polite">Choose a local date, time, and IANA zone.</pre></div>
        <label className="field">Compute method <select id="solve-backend" defaultValue="auto"><option value="auto">Automatic</option><option value="gpu">WebGPU</option><option value="cpu">CPU (WASM)</option></select><small>Automatic uses WebGPU when it passes its self-test, otherwise CPU.</small></label>
        <label className="field">Intensity <select id="solve-intensity" defaultValue="balanced"><option value="low">Low</option><option value="balanced">Balanced</option><option value="high">High</option></select></label>
        <label className="field">Unit size <input id="solve-unit-size" type="number" min="1" max="100" step="1" defaultValue="10"/><small>Small units are easier to retry.</small></label>
      </div>
      <div className="setup-footer"><p><strong>{accountRequired ? "Sign in before starting." : "Nothing starts automatically."}</strong> {accountRequired ? "Create an account or sign in to reserve candidate ranges." : "Starting requests an assigned range and starts your browser worker."}</p><div className="setup-actions"><button id="solve-unit" className="button button-primary button-large" onClick={onStart} disabled={campaignState !== "ready" || accountRequired}>{accountRequired ? "Sign in to start" : "Start contributing"} <span aria-hidden="true">→</span></button><button id="new-solve-run" className="button button-quiet" type="button" disabled={accountRequired}>New run</button></div></div>
    </div>
  </section>;
}

export function RunDashboardView({ state = "idle", message = "Automatic mode will test WebGPU before evaluating a complete assigned unit.", uploadMessage = "No pending unit upload." }) {
  const live = state === "running" || state === "paused" || state === "uploading";
  return <section id="run-dashboard" className="run-section" aria-labelledby="run-heading">
    <div className="section-heading"><div><p className="eyebrow">LIVE RUN</p><h2 id="run-heading">Your browser’s contribution</h2></div><span className="run-indicator"><i/> {state === "idle" ? "Ready" : state === "uploading" ? "Submitting result" : state[0].toUpperCase() + state.slice(1)}</span></div>
    <div className="run-card">
      <div className="run-controls"><button id="pause-solve" className="button button-light" disabled={!live || state === "paused"}>Pause</button><button id="resume-solve" className="button button-light" disabled={state !== "paused"}>Resume</button><button id="stop-solve" className="button button-stop" disabled={!live}>Stop</button><button id="solve-switch-cpu" className="button button-light" hidden>Switch to CPU</button></div>
      <p id="solve-backend-status" className="run-message" aria-live="polite">{message}</p>
      <p id="solve-upload-status" className="run-message run-message-muted" aria-live="polite">{uploadMessage}</p>
      <pre id="solve-output" className="run-output" aria-live="polite">{state === "idle" ? "Ready. Choose your contribution settings, then start." : message}</pre>
    </div>
  </section>;
}

export function LeaderboardView({ state = "loading", rows = [], refreshedAt = null, onRetry = () => {} }) {
  return <section id="leaderboard" className="leaderboard-section" aria-labelledby="credits-heading"><div id="credits-section">
    <div className="section-heading leaderboard-heading"><div><p className="eyebrow">COMMUNITY</p><h2 id="credits-heading">Volunteer leaderboard</h2></div><span className="leaderboard-note">Public aliases only</span></div>
    <p className="section-intro">See each person’s accepted candidate ranges, longest program found, and contribution credits. Ranks reflect accepted contribution credits.</p>
    <p id="credits-status" className="table-state" role="status" aria-live="polite">{state === "loading" ? "Loading the latest snapshot…" : state === "not-ready" ? "No public contribution snapshot is available yet." : state === "empty" ? "No public contributors are listed yet." : state === "error" ? "Leaderboard is temporarily unavailable." : "Current public contribution snapshot."}</p>
    {state === "error" && <div className="table-error"><button className="button button-quiet" onClick={onRetry}>Try again</button></div>}
    {state === "ready" && <><div className="table-wrap"><table id="credits-table"><thead><tr><th scope="col">Rank</th><th scope="col">Contributor</th><th scope="col">Candidate ranges</th><th scope="col">Longest found</th><th scope="col">Credits</th><th scope="col">30 days</th></tr></thead><tbody id="credits-rows">{rows.map(row => <tr key={`${row.rank}-${row.alias}`}><td className="rank-cell">{row.rank}</td><td className="alias-cell">{row.alias}</td><td>{row.processedRanges?.toLocaleString() ?? "—"}</td><td>{row.maxProgramLength === null || row.maxProgramLength === undefined ? "—" : `${row.maxProgramLength} nibbles`}</td><td className="total-cell">{row.lifetime?.total}</td><td>{row.last30Days?.total}</td></tr>)}</tbody></table></div>{rows.some(row => row.processedRanges === undefined || row.maxProgramLength === undefined) && <p className="snapshot-time">Range totals and longest finds are not yet available for every contributor.</p>}{refreshedAt && <p className="snapshot-time">Snapshot refreshed {new Date(refreshedAt).toLocaleString()}</p>}</>}
  </div></section>;
}

export function HistoryView({ state = "unavailable", items = [] }) {
  return <section className="history-card"><p className="eyebrow">YOUR HISTORY</p><h3>Contribution history</h3>
    {state === "ready" ? <ul>{items.map(item => <li key={item.id}>{item.label} <span>{item.status}</span></li>)}</ul> : <p>Sign in to keep your processed ranges and longest finds together under your account.</p>}
  </section>;
}

export function CapabilityNotice({ state = "supported" }) {
  if (state === "unsupported") return <section className="capability-notice" role="alert"><strong>This browser cannot run the evaluator.</strong><span>Use a current browser with WebAssembly support, or try another device.</span></section>;
  return <section className="capability-notice"><strong>An account is required to participate.</strong><span>WebGPU is optional. The exact WASM CPU path remains available.</span></section>;
}

export function DiagnosticLabView() {
  return <details className="diagnostic-lab"><summary>Evaluator diagnostics</summary>
    <section className="diagnostic-card"><h3>Evaluate one candidate</h3><p>Developer diagnostic. This does not reserve campaign work.</p><label className="field">Declared length (1–16)<input id="length" type="number" min="1" max="16" defaultValue="4"/></label><label className="field">Candidate ID<input id="id" inputMode="numeric" defaultValue="143"/></label><label className="field">Backend<select id="backend"><option value="auto">Automatic</option><option value="gpu">WebGPU, then CPU fallback</option><option value="cpu">WASM CPU</option></select></label><button id="start" className="button button-light">Evaluate candidate</button> <button id="cancel" className="button button-quiet" disabled>Cancel</button><pre id="output" className="run-output" aria-live="polite">Diagnostic ready.</pre></section>
    <section className="diagnostic-card"><h3>Full-space benchmark</h3><p>Developer-only exhaustive search. This can take a long time and use substantial device power.</p><label className="field">Program length<select id="search-length" defaultValue="6">{[1,2,3,4,5,6,7,8].map(length=><option key={length} value={length}>{length}</option>)}</select></label><label className="field">Backend<select id="search-backend"><option value="auto">Automatic</option><option value="webgpu">WebGPU</option><option value="cpu">WASM CPU</option></select></label><button id="search" className="button button-light">Search full space</button><pre id="search-output" className="run-output" aria-live="polite">Ready. Full-space search is a developer diagnostic.</pre></section>
  </details>;
}

export function VolunteerPage({ account = { state: "guest" }, campaignState = "ready",
  leaderboard = { state: "not-ready", rows: [] }, device = { state: "idle" }, onGetStarted, onSignIn, onSignOut,
  onDeviceCheck, onDeviceCancel, onLeaderboardRetry, unsupported = false, children }) {
  return <AppShell account={account} onSignIn={onSignIn} onSignOut={onSignOut}>
    <div className="page-container"><LandingView accountState={account.state} onGetStarted={onGetStarted}/>
      <CapabilityNotice state={unsupported ? "unsupported" : "supported"}/>
      <DeviceCheckView {...device} onCheck={onDeviceCheck} onCancel={onDeviceCancel}/>
      <HowItWorksView/>
      <SolveSetupView campaignState={campaignState} accountState={account.state} onStart={onGetStarted}/>
      <RunDashboardView/>
      <LeaderboardView {...leaderboard} onRetry={onLeaderboardRetry}/>
      <div className="account-history-grid" id="account-options"><AccountView state={account.state} error={account.error} processedRanges={account.processedRanges ?? null} maxProgramLength={account.maxProgramLength ?? null} onSignOut={onSignOut}/><HistoryView state="unavailable"/></div>
      {children}
      <DiagnosticLabView/>
    </div>
  </AppShell>;
}
