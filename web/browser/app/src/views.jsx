import React from "react";
import { Link, NavLink } from "react-router-dom";
import { formatFullRangeEstimate } from "./controllers/range-estimate.js";
import { copyTextToClipboard } from "./controllers/error-diagnostic.js";
import "./keep-screen-on.css";

function ErrorDiagnosticCopy({ diagnostic }) {
  const [copyStatus, setCopyStatus] = React.useState("");
  if (!diagnostic) return null;
  return <div className="error-diagnostic-copy"><button className="button button-quiet" type="button" onClick={async () => {
    const copied = await copyTextToClipboard(diagnostic);
    setCopyStatus(copied ? "Diagnostic hex copied." : "Copy was blocked. Select the diagnostic below to copy it.");
  }}>Copy diagnostic hex</button><span role="status" aria-live="polite">{copyStatus}</span>{copyStatus.includes("Select the diagnostic") && <code className="error-diagnostic-value" tabIndex="0">{diagnostic}</code>}</div>;
}

function KeepScreenOnControl() {
  const [status, setStatus] = React.useState({ active: false, message: "" });
  const sentinel = React.useRef(null);
  const requested = React.useRef(false);
  const wasHidden = React.useRef(false);
  const secureContext = typeof window !== "undefined" && window.isSecureContext;
  const supported = typeof navigator !== "undefined" && typeof navigator.wakeLock?.request === "function";
  const canRequest = secureContext && supported;

  React.useEffect(() => {
    if (!canRequest) return undefined;
    let mounted = true;
    const acquire = async () => {
      if (!requested.current || document.visibilityState !== "visible" || sentinel.current) return;
      try {
        const lock = await navigator.wakeLock.request("screen");
        if (!requested.current || !mounted) {
          await lock.release();
          return;
        }
        sentinel.current = lock;
        setStatus({ active: true, message: "The screen will stay on while this page is visible." });
        lock.addEventListener("release", () => {
          if (sentinel.current === lock) sentinel.current = null;
          if (mounted) setStatus({ active: false, message: requested.current
            ? "The browser released the screen lock. It will be requested again if you return to this page."
            : "The screen lock is off." });
        }, { once: true });
      } catch {
        if (mounted) setStatus({ active: false, message: "This browser could not keep the screen on. The run can continue while the page is open." });
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        wasHidden.current = true;
        return;
      }
      if (requested.current && wasHidden.current) {
        wasHidden.current = false;
        void acquire();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      mounted = false;
      requested.current = false;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      const lock = sentinel.current;
      sentinel.current = null;
      if (lock) void lock.release();
    };
  }, [canRequest]);

  const toggle = async () => {
    if (!canRequest) return;
    if (requested.current) {
      requested.current = false;
      const lock = sentinel.current;
      sentinel.current = null;
      if (lock) await lock.release();
      setStatus({ active: false, message: "The screen lock is off." });
    } else {
      requested.current = true;
      wasHidden.current = false;
      if (document.visibilityState !== "visible") {
        setStatus({ active: false, message: "Return to this page to keep the screen on." });
      } else {
        try {
          const lock = await navigator.wakeLock.request("screen");
          if (!requested.current) { await lock.release(); return; }
          sentinel.current = lock;
          setStatus({ active: true, message: "The screen will stay on while this page is visible." });
          lock.addEventListener("release", () => {
            if (sentinel.current === lock) sentinel.current = null;
            setStatus({ active: false, message: requested.current
              ? "The browser released the screen lock. It will be requested again if you return to this page."
              : "The screen lock is off." });
          }, { once: true });
        } catch {
          requested.current = false;
          setStatus({ active: false, message: "This browser could not keep the screen on. The run can continue while the page is open." });
        }
      }
    }
  };

  const unavailableMessage = !secureContext
    ? "Open this site over HTTPS to request screen wake lock."
    : "This browser does not support screen wake lock. The run can continue while the page is open.";
  return <div className="keep-screen-on-control">
    <button className="button button-light" type="button" onClick={toggle} disabled={!canRequest} aria-pressed={requested.current}>
      {status.active ? "Screen on · Turn off" : requested.current ? "Screen lock paused · Turn off" : "Keep screen on"}
    </button>
    <small role="status" aria-live="polite">{status.message || (canRequest ? "Prevents the screen from dimming during a run." : unavailableMessage)} This may use more battery.</small>
  </div>;
}

export function AppShell({ account, onSignOut, liveRun = { available: false, state: "idle" }, children }) {
  return <div className="site-shell" data-account-state={account?.state ?? "loading"}>
    <header className="topbar">
      <Link className="brand" to="/" aria-label="4917 volunteer search home"><span className="brand-mark">49</span><span>Search volunteers</span></Link>
      <nav aria-label="Main navigation">
        <NavLink to="/" end>Campaign</NavLink>
        <NavLink to="/run-configuration">Run setup</NavLink>
        <NavLink to="/device">Device &amp; speed</NavLink>
        {liveRun.available && <NavLink to="/live-run">{liveRun.state === "paused" ? "Run paused" : liveRun.state === "scheduled" ? "Scheduled run" : "Live run"}</NavLink>}
        <NavLink to="/leaderboard">Leaderboard</NavLink>
        {account?.state === "signed-in" && <NavLink to="/account">Account</NavLink>}
      </nav>
      <div className="account-nav">
        {account?.state === "signed-in" ? <><span className="signed-in-label">Signed in</span><button className="button button-quiet" onClick={onSignOut}>Sign out</button></> :
          <Link className="button button-quiet" to="/login">Sign in / create account</Link>}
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
      <div className="hero-actions"><button className="button button-primary button-large" onClick={onGetStarted}>{accountState === "signed-in" ? "Configure a run" : "Create an account to volunteer"} <span aria-hidden="true">↗</span></button><a className="text-link" href="#how-it-works">See how it works</a></div>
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

function SpeedRateChart({ title, history = [] }) {
  const points = history.filter(point => Number.isFinite(point.elapsedSeconds) && Number.isFinite(point.candidatesPerSecond));
  if (!points.length) return null;
  const maxRate = Math.max(...points.map(point => point.candidatesPerSecond), 1);
  const coords = points.map(point => `${18 + Math.min(point.elapsedSeconds / 30, 1) * 324},${112 - point.candidatesPerSecond / maxRate * 82}`);
  const latest = coords.at(-1).split(",").map(Number);
  const formatRate = value => value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 1_000 ? `${(value / 1_000).toFixed(0)}k` : String(Math.round(value));
  return <figure className="speed-rate-chart">
    <figcaption>{title} <span>{formatRate(points.at(-1).candidatesPerSecond)} candidates/s</span></figcaption>
    <svg viewBox="0 0 360 142" role="img" aria-label={`${title}. Throughput ranged from ${formatRate(Math.min(...points.map(point => point.candidatesPerSecond)))} to ${formatRate(maxRate)} candidates per second over ${Math.round(points.at(-1).elapsedSeconds)} seconds.`}>
      <line x1="18" y1="20" x2="18" y2="112"/><line x1="18" y1="112" x2="342" y2="112"/>
      <line className="speed-chart-gridline" x1="18" y1="66" x2="342" y2="66"/>
      <text x="18" y="132">0s</text><text x="342" y="132" textAnchor="end">30s</text>
      <text x="15" y="15" textAnchor="start">{formatRate(maxRate)}</text>
      <polyline points={coords.join(" ")}/><circle cx={latest[0]} cy={latest[1]} r="3.5"/>
    </svg>
    <small>Search throughput over the timed phase</small>
  </figure>;
}

export function DeviceCheckView({ state = "idle", result = null, error = "", diagnostic = "", speedTest = { state: "idle" }, onCheck = () => {}, onCancel = () => {}, onSpeedTest = () => {}, onSpeedTestCancel = () => {} }) {
  const checking = state === "checking";
  const speedRunning = speedTest.state === "running";
  const speedResult = speedTest.result;
  const recommendation = speedResult?.recommendedBackend;
  const rateView = (label, value) => <div className={`speed-test-backend${value?.rate ? "" : " calibration-unavailable"}`}><span>{label} · {value?.rate ? `${Math.round(value.elapsedSeconds)} seconds measured` : "unavailable"}</span><strong>{value?.rate ? `${value.rate.toLocaleString()} candidates/s` : "Unavailable"}</strong>{value?.rate ? <small>Estimated full 9-nibble range: {formatFullRangeEstimate(value.rate)}</small> : <><p>{value?.reason || "This evaluator could not complete the speed test."}</p><ErrorDiagnosticCopy diagnostic={value?.diagnostic}/></>}<SpeedRateChart title={`${label} throughput`} history={value?.history}/></div>;
  return <section className={`device-card state-${state}`} aria-labelledby="device-heading">
    <div className="device-copy"><p className="eyebrow">OPTIONAL DEVICE CHECK</p><h2 id="device-heading">See how your browser performs</h2>
      <p>Check that the browser can start the WASM CPU and WebGPU evaluators. The speed test measures each available path; Automatic prefers WebGPU and falls back to your configured CPU workers.</p>
      {state === "error" && <div className="device-error" role="alert"><p className="inline-error">{error || "The device check could not complete."}</p><ErrorDiagnosticCopy diagnostic={diagnostic}/></div>}
      {checking && <p className="inline-status" role="status">Checking whether the WASM and WebGPU evaluators can start…</p>}
      {state === "complete" && result && <div className="calibration-results" role="status">
        <div className="calibration-backend"><span>CPU (WASM)</span><strong>{result.cpu?.available ? "Available" : "Unavailable"}</strong>{!result.cpu?.available && <><p>{result.cpu?.reason || "The WASM CPU evaluator could not start."}</p><ErrorDiagnosticCopy diagnostic={result.cpu?.diagnostic}/></>}</div>
        <div className="calibration-backend"><span>WebGPU</span><strong>{result.gpu?.available ? "Available" : "Unavailable"}</strong>{!result.gpu?.available && <><p>{result.gpu?.reason || "WebGPU could not start."}</p><ErrorDiagnosticCopy diagnostic={result.gpu?.diagnostic}/></>}</div>
        {result.environmentNotice && <p className="environment-notice">{result.environmentNotice}</p>}
      </div>}
      <div className="speed-test-panel" aria-labelledby="speed-test-heading">
        <h3 id="speed-test-heading">Compare evaluator speed</h3>
        <p>Measures single-worker WASM, then WASM with the configured CPU worker count, then WebGPU. Each available backend runs for 30 seconds after warm-up. If only one CPU worker is configured, the duplicate multicore phase is skipped. Quick searches advance to longer program lengths to reduce restarts and smooth the graph. Automatic uses WebGPU first, then your configured CPU workers if WebGPU cannot run.</p>
        {speedRunning && <><div className="speed-test-status" role="status"><span>{speedTest.progress?.backend === "webgpu" ? "WebGPU" : speedTest.progress?.backend === "cpu-multicore" ? `WASM CPU · ${speedTest.progress?.workerCount ?? "configured"} workers` : "WASM CPU · 1 worker"} speed test{speedTest.progress ? ` · ${Math.min(30, Math.floor(speedTest.progress.measuredSeconds))} of 30 seconds measured` : " · preparing the evaluator"}.</span><span>{speedTest.progress?.rate ? `${speedTest.progress.rate.toLocaleString()} candidates/s in the current sample` : "Keep this page open."}</span></div><div className="speed-test-results speed-test-live-charts">{speedTest.histories?.cpu?.length > 0 && <div className="speed-test-backend"><span>WASM CPU · 1 worker · {speedTest.progress?.backend === "cpu" ? "in progress" : "finished"}</span><SpeedRateChart title="Single-worker WASM throughput" history={speedTest.histories.cpu}/></div>}{speedTest.histories?.["cpu-multicore"]?.length > 0 && <div className="speed-test-backend"><span>WASM CPU · {speedTest.progress?.workerCount ?? speedResult?.cpuWorkers ?? "configured"} workers · {speedTest.progress?.backend === "cpu-multicore" ? "in progress" : "finished"}</span><SpeedRateChart title="Multicore WASM throughput" history={speedTest.histories["cpu-multicore"]}/></div>}{speedTest.histories?.webgpu?.length > 0 && <div className="speed-test-backend"><span>WebGPU · {speedTest.progress?.backend === "webgpu" ? "in progress" : "finished"}</span><SpeedRateChart title="WebGPU throughput" history={speedTest.histories.webgpu}/></div>}</div></>}
        {speedResult && <div className="speed-test-results" role="status">{rateView("WASM CPU · 1 worker", speedResult.cpu)}{speedResult.cpuMulticore && rateView(`WASM CPU · ${speedResult.cpuWorkers} workers`, speedResult.cpuMulticore)}{rateView("WebGPU", speedResult.gpu)}{recommendation && <p className="speed-test-recommendation">Recommended default: <strong>Automatic · WebGPU first when available, then WASM CPU · {speedResult.cpuWorkers} workers</strong>. This device's speed test found {recommendation === "gpu" ? "WebGPU usable" : "WASM CPU to be the available recommended path"}; run configuration is set to Automatic and saved on this device.</p>}{!recommendation && <p className="inline-error">No evaluator returned a usable speed result, so the saved compute method was not changed.</p>}{speedResult.environmentNotice && <small className="environment-notice">{speedResult.environmentNotice}</small>}</div>}
        {speedTest.state === "error" && <div className="device-error" role="alert"><p className="inline-error">The speed test could not complete. {speedTest.error}</p><ErrorDiagnosticCopy diagnostic={speedTest.diagnostic}/></div>}
        <div className="speed-test-actions">{speedRunning ? <button className="button button-quiet" type="button" onClick={onSpeedTestCancel}>Cancel speed test</button> : <button className="button button-quiet" type="button" disabled={checking} onClick={onSpeedTest}>{speedTest.state === "complete" ? "Run speed test again" : "Run configured-backend speed test"}</button>}<span>Up to 90 seconds measured when single CPU, multicore CPU, and WebGPU are available, plus warm-up.</span></div>
      </div>
    </div>
    <div className="device-actions">{checking ? <button className="button button-secondary" onClick={onCancel}>Cancel check</button> :
      <button className="button button-secondary" disabled={speedRunning} onClick={onCheck}>{state === "complete" ? "Check again" : "Check my device"}</button>}
      <span>Quick capability check · no speed result</span></div>
  </section>;
}

export function AccountView({ state = "guest", error = "", processedRanges = null, bestByProgramLength = [], onSignOut = () => {}, showSignOut = true }) {
  if (state === "loading") return <section className="account-card"><p className="eyebrow">YOUR ACCOUNT</p><p id="account-status" role="status">Checking sign-in…</p></section>;
  if (state === "signed-in") return <section className="account-card account-signed"><div className="account-overview"><p className="eyebrow">YOUR ACCOUNT</p><h3>Individual contribution</h3><p id="account-status" role="status">{processedRanges === null ? "Your account is signed in. Individual search stats are not available yet." : "Your accepted search results are credited to this account."}</p><div className="account-metrics" aria-label="Your search results">
    <div><strong>{processedRanges === null ? "—" : processedRanges.toLocaleString()}</strong><span>candidate ranges processed</span></div>
  </div>
  <div className="personal-bests"><div className="personal-bests-heading"><h4>Personal bests by program length</h4><p>Each row is your longest-output program found at that length.</p></div>
    {bestByProgramLength.length ? <div className="table-wrap"><table><caption className="visually-hidden">Your longest-output program for each program length and the candidate range where it was found</caption><thead><tr><th scope="col">Program length</th><th scope="col">Output length</th><th scope="col">Best program</th><th scope="col">Candidate range found</th></tr></thead><tbody>{bestByProgramLength.map(record => <tr key={record.programLength}><th scope="row">{record.programLength} nibbles</th><td className="total-cell">{record.outputLength?.toLocaleString() ?? "—"}</td><td className="program-cell"><code>{record.program ?? "—"}</code></td><td>{record.candidateRange ?? "—"}</td></tr>)}</tbody></table></div> : <p className="personal-bests-empty">No personal bests have been recorded yet. Completed candidate ranges will update this table.</p>}
  </div></div>{showSignOut && <form id="account-logout" action="/api/account/logout" method="post" onSubmit={event => { event.preventDefault(); onSignOut(); }}><button className="button button-quiet" type="submit">Sign out</button></form>}</section>;
  if (state === "unavailable") return <section className="account-card"><div><p className="eyebrow">ACCOUNT REQUIRED</p><h3>Sign-in status unavailable</h3><p id="account-status" role="status">{error || "Account status is temporarily unavailable."} You need an account to participate.</p></div></section>;
  return <section className="account-card"><div><p className="eyebrow">ACCOUNT REQUIRED</p><h3>Create an account to participate</h3><p id="account-status" role="status">You need to sign in before your browser can reserve candidate ranges.</p><p>Your processed ranges and longest finds will be tracked on your account.</p></div>
    <div id="account-sign-in" className="provider-actions"><form action="/api/account/google/start" method="post"><button className="button button-light" type="submit">Continue with Google</button></form><form action="/api/account/github/start" method="post"><button className="button button-dark" type="submit">Continue with GitHub</button></form></div>
  </section>;
}

export function RunLaunchView({ campaignState = "loading", accountState = "guest" }) {
  const accountRequired = accountState !== "signed-in";
  return <section id="run-launch" className="solve-section" aria-labelledby="solve-heading">
    <div className="section-heading solve-heading"><div><p className="eyebrow">YOUR CONTRIBUTION</p><h2 id="solve-heading">Ready to run?</h2></div><Link className="text-link" to="/run-configuration">Review run configuration →</Link></div>
    {campaignState === "unavailable" && <p className="inline-error" role="alert">Campaign settings are unavailable. Please try again later.</p>}
    {campaignState === "empty" && <p className="empty-state">No campaigns are open right now.</p>}
    <div className="setup-card">
      <p className="run-launch-note">Your saved run type and device settings will be applied when you start.</p>
      <div className="setup-footer"><p><strong>{accountRequired ? "Sign in before starting." : "Nothing starts automatically."}</strong> {accountRequired ? "Create an account or sign in to reserve candidate ranges." : "Start uses your saved run configuration and requests an assigned range."}</p><div className="setup-actions"><button id="solve-unit" className="button button-primary button-large" disabled={campaignState !== "ready" || accountRequired}>{accountRequired ? "Sign in to start" : "Start run"} <span aria-hidden="true">→</span></button><KeepScreenOnControl/></div></div>
    </div>
  </section>;
}

export function RunConfigurationView({ campaignState = "loading", accountState = "guest" }) {
  return <div className="page-container route-page run-configuration-page">
    <header className="route-heading"><p className="eyebrow">YOUR CONTRIBUTION</p><h1>Run configuration</h1><p>Choose how your browser should contribute. Settings save on this device and are used when you start a run.</p></header>
    {campaignState === "unavailable" && <p className="inline-error" role="alert">Campaign settings are unavailable. Please try again later.</p>}
    {campaignState === "empty" && <p className="empty-state">No campaigns are open right now.</p>}
    <div className="setup-card">
      <div className="setup-grid">
        <div className="campaign-summary field-wide" aria-label="Campaign details"><span className="campaign-mark" aria-hidden="true">16</span><div><strong>Longest-program search</strong><p>One campaign · server-selected 7-nibble prefix · browser searches assigned ranges across the remaining 9 nibbles.</p><small>Each range may contain programs with different lengths. You do not choose a length.</small></div></div>
        <label className="field field-wide visually-hidden" id="solve-length-label" aria-hidden="true">Campaign<select id="solve-length" defaultValue=""><option value="">Loading campaign…</option></select><small id="solve-length-help">Campaign selected by server.</small></label>
        <fieldset className="run-mode-picker field-wide"><legend>Choose a run type</legend>
          <label className="run-mode-option"><input type="radio" name="run-type" value="manual" defaultChecked/><span><strong>Just keep going</strong><small>Continue requesting ranges until you pause or stop.</small></span></label>
          <label className="run-mode-option"><input type="radio" name="run-type" value="schedule"/><span><strong>Scheduled</strong><small>Run only during the days and hours you choose.</small></span></label>
          <label className="run-mode-option"><input type="radio" name="run-type" value="duration"/><span><strong>Run for</strong><small>Choose how long this run should stay active.</small></span></label>
          <label className="run-mode-option"><input type="radio" name="run-type" value="count"/><span><strong>Run until</strong><small>Stop after a candidate target or at a date and time.</small></span></label>
          <select id="solve-mode" defaultValue="manual" aria-label="Run type" className="visually-hidden"><option value="manual">Just keep going</option><option value="schedule">Schedules</option><option value="count">Run until X candidates</option><option value="duration">Run for X minutes</option><option value="deadline">Run until a date and time</option></select>
        </fieldset>
        <label className="field" id="solve-allowance-label" hidden>Candidate allowance <input id="solve-allowance" type="text" inputMode="numeric" defaultValue="18446744073709551616"/></label>
        <fieldset className="field field-wide mode-fields duration-fields" id="solve-duration-label" hidden><legend>Run duration</legend>
          <div className="duration-control"><label className="field">Run for<input id="solve-duration" type="number" min="1" step="1" defaultValue="10"/></label><label className="field">Duration unit<select id="solve-duration-unit" defaultValue="minutes"><option value="minutes">Minutes</option><option value="hours">Hours</option><option value="days">Days</option><option value="weeks">Weeks</option></select></label></div>
          <small>The timer starts when you start the run and pauses when you pause it.</small>
        </fieldset>
        <fieldset className="field field-wide schedule-fields" id="solve-schedule-fields" hidden><legend>Weekly schedule · <span id="schedule-time-zone-label">your local time</span></legend>
          <div className="schedule-days">{[["mon","Monday"],["tue","Tuesday"],["wed","Wednesday"],["thu","Thursday"],["fri","Friday"],["sat","Saturday"],["sun","Sunday"]].map(([value,label])=><label key={value}><input type="checkbox" name="schedule-day" value={value} defaultChecked={value !== "sat" && value !== "sun"}/><span>{label}</span></label>)}</div>
          <div className="setup-grid schedule-time-grid"><label className="field">Start time<input id="solve-schedule-start" type="time" defaultValue="09:00"/></label><label className="field">End time<input id="solve-schedule-end" type="time" defaultValue="17:00"/></label></div>
          <small>Scheduled runs start and pause automatically while this page is open and visible. Your device’s local time zone is used.</small>
        </fieldset>
        <fieldset className="field field-wide mode-fields until-fields" id="solve-until-fields" hidden><legend>Stop when</legend>
          <label className="field until-condition">Stop condition<select id="solve-until-condition" defaultValue="count"><option value="count">After a number of candidate ranges</option><option value="deadline">At a date and time</option></select></label>
          <label className="field" id="solve-count-label" hidden>Candidate ranges<input id="solve-count" type="number" min="1" max="65536" step="1" defaultValue="100"/><small>Stop after this many candidate ranges have been processed.</small></label>
          <div className="field field-wide" id="solve-deadline-fields" hidden><div className="setup-grid deadline-grid"><label className="field">Local date<input id="solve-deadline-date" type="date"/></label><label className="field">Local time<input id="solve-deadline-time" type="time" step="60"/></label><label className="field">IANA time zone<input id="solve-time-zone" type="text" autoComplete="off"/></label><label className="field" id="solve-offset-label" hidden>Repeated time offset<select id="solve-offset"/></label></div><pre id="solve-deadline-preview" className="deadline-preview" aria-live="polite">Choose a local date, time, and IANA zone.</pre></div>
        </fieldset>
        <label className="field">Compute method <select id="solve-backend" defaultValue="auto"><option value="auto">Automatic</option><option value="gpu">WebGPU</option><option value="cpu">CPU (WASM)</option></select><small>Automatic tries WebGPU first, then uses your configured CPU worker count if WebGPU is unavailable. CPU remains available even when WebGPU works.</small></label>
        <label className="field">CPU workers <select id="solve-cpu-workers" defaultValue="auto"><option value="auto">Auto · recommended</option>{Array.from({ length: 8 }, (_, index) => index + 1).map(count => <option key={count} value={count}>{count} {count === 1 ? "worker" : "workers"}</option>)}</select><small>Auto uses max(1, reported logical processors − 2), capped at 8. The speed test measures this configured count.</small></label>
        <label className="field">Intensity <select id="solve-intensity" defaultValue="balanced"><option value="low">Low</option><option value="balanced">Balanced</option><option value="high">High</option></select></label>
        <label className="field">Unit size <input id="solve-unit-size" type="number" min="1" max="100" step="1" defaultValue="10"/><small>Small units are easier to retry.</small></label>
      </div>
      <div className="setup-footer"><p><strong>{accountState !== "signed-in" ? "Sign in before starting." : "Changes save automatically."}</strong> {accountState !== "signed-in" ? "Create an account or sign in to reserve candidate ranges." : "Return to the campaign and start when you are ready."}</p><Link className="button button-primary button-large" to="/">Back to campaign</Link></div>
    </div>
  </div>;
}

export function RunDashboardView({ state = "idle", message = "Automatic tries WebGPU first, then falls back to the configured WASM CPU workers.", uploadMessage = "No pending unit upload." }) {
  const live = state === "running" || state === "active" || state === "paused" || state === "uploading" || state === "scheduled";
  return <section id="run-dashboard" className="run-section" aria-labelledby="run-heading">
    <div className="section-heading"><div><p className="eyebrow">LIVE RUN</p><h2 id="run-heading">Your browser’s contribution</h2></div><span className="run-indicator"><i/> {state === "idle" ? "Ready" : state === "uploading" ? "Submitting result" : state[0].toUpperCase() + state.slice(1)}</span></div>
    <div className="run-card">
      <div className="run-controls"><button id="pause-solve" className="button button-light" disabled={!live || state === "paused"}>Pause</button><button id="resume-solve" className="button button-light" disabled={state !== "paused"}>Resume</button><button id="stop-solve" className="button button-stop" disabled={!live}>Stop</button><button id="solve-switch-cpu" className="button button-light" hidden>Switch to CPU</button><button id="new-solve-run" type="button" hidden>New run</button></div>
      <p id="solve-backend-status" className="run-message" aria-live="polite">{message}</p>
      <p id="solve-upload-status" className="run-message run-message-muted" aria-live="polite">{uploadMessage}</p>
      <pre id="solve-output" className="run-output" aria-live="polite">{state === "idle" ? "Ready. Review your saved run configuration, then start." : message}</pre>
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

export function CapabilityNotice({ state = "supported", error = "", diagnostic = "" }) {
  if (state === "unsupported") return <section className="capability-notice capability-error" role="alert"><div><strong>The evaluator could not start in this browser.</strong><span>{error || "The CPU worker failed during its startup check. This does not yet tell us whether the worker or WebAssembly load failed."}</span></div><ErrorDiagnosticCopy diagnostic={diagnostic}/></section>;
  return <section className="capability-notice"><strong>An account is required to participate.</strong><span>WebGPU is optional. The exact WASM CPU path remains available.</span></section>;
}

export function DiagnosticLabView() {
  return <details className="diagnostic-lab"><summary>Evaluator diagnostics</summary>
    <section className="diagnostic-card"><h3>Evaluate one candidate</h3><p>Developer diagnostic. This does not reserve campaign work.</p><label className="field">Declared length (1–16)<input id="length" type="number" min="1" max="16" defaultValue="4"/></label><label className="field">Candidate ID<input id="id" inputMode="numeric" defaultValue="143"/></label><label className="field">Backend<select id="backend"><option value="auto">Automatic</option><option value="gpu">WebGPU, then CPU fallback</option><option value="cpu">WASM CPU</option></select></label><button id="start" className="button button-light">Evaluate candidate</button> <button id="cancel" className="button button-quiet" disabled>Cancel</button><pre id="output" className="run-output" aria-live="polite">Diagnostic ready.</pre></section>
    <section className="diagnostic-card"><h3>Full-space benchmark</h3><p>Developer-only exhaustive search. This can take a long time and use substantial device power.</p><label className="field">Program length<select id="search-length" defaultValue="6">{[1,2,3,4,5,6,7,8].map(length=><option key={length} value={length}>{length}</option>)}</select></label><label className="field">Backend<select id="search-backend"><option value="auto">Automatic</option><option value="webgpu">WebGPU</option><option value="cpu">WASM CPU</option></select></label><button id="search" className="button button-light">Search full space</button><pre id="search-output" className="run-output" aria-live="polite">Ready. Full-space search is a developer diagnostic.</pre></section>
  </details>;
}

export function CampaignPageView({ account = { state: "guest" }, campaignState = "ready", onConfigureRun }) {
  return <div className="page-container">
    <LandingView accountState={account.state} onGetStarted={onConfigureRun}/>
    <CapabilityNotice state="supported"/>
    <RunLaunchView campaignState={campaignState} accountState={account.state}/>
    <HowItWorksView/>
    <DiagnosticLabView/>
  </div>;
}

export function LiveRunPageView({ state = "idle", message, uploadMessage }) {
  const statusMessage = message ?? (state === "paused"
    ? "This run is paused. Resume it here when you want to continue."
    : state === "scheduled"
      ? "The schedule is active. This page will start work during its configured window."
      : "Your browser is processing the assigned candidate range. You can navigate elsewhere in this site while it continues.");
  return <div className="page-container route-page live-run-page">
    <header className="route-heading"><p className="eyebrow">YOUR CONTRIBUTION</p><h1>Live run</h1><p>Your search keeps running while you move between pages in this site. Use these controls to pause, resume, or stop it.</p></header>
    <RunDashboardView state={state} message={statusMessage} uploadMessage={uploadMessage}/>
  </div>;
}

export function DevicePerformancePageView({ device = { state: "idle" }, speedTest, onDeviceCheck, onDeviceCancel, onSpeedTest, onSpeedTestCancel, unsupported = false }) {
  return <div className="page-container route-page device-performance-page">
    <header className="route-heading"><p className="eyebrow">DEVICE DIAGNOSTICS</p><h1>Device check &amp; speed test</h1><p>Check evaluator support and compare real search throughput on this device. These checks do not reserve campaign work.</p></header>
    {unsupported && <CapabilityNotice state="unsupported" error={device.error} diagnostic={device.diagnostic}/>}
    <DeviceCheckView {...device} speedTest={speedTest} onCheck={onDeviceCheck} onCancel={onDeviceCancel} onSpeedTest={onSpeedTest} onSpeedTestCancel={onSpeedTestCancel}/>
  </div>;
}

export function AccountPageView({ account = { state: "guest" } }) {
  return <div className="page-container route-page account-page">
    <header className="route-heading"><p className="eyebrow">YOUR CONTRIBUTION</p><h1>Account &amp; results</h1><p>Track processed candidate ranges and your longest-output program at each program length.</p></header>
    {account.state === "guest" ? <section className="account-card account-page-prompt"><div><p className="eyebrow">ACCOUNT REQUIRED</p><h2>Sign in to see your results</h2><p>Your processed ranges and personal bests are saved to your account.</p></div><Link className="button button-primary" to="/login">Sign in / create account</Link></section> :
      <div className="account-history-grid"><AccountView state={account.state} error={account.error} processedRanges={account.processedRanges ?? null} bestByProgramLength={account.bestByProgramLength ?? []} showSignOut={false}/><HistoryView state="unavailable"/></div>}
  </div>;
}

export function LoginPageView({ account = { state: "guest" } }) {
  return <div className="page-container route-page login-page">
    <header className="route-heading"><p className="eyebrow">JOIN THE SEARCH</p><h1>Sign in to participate</h1><p>An account is required to reserve candidate ranges and receive credit for your results.</p></header>
    {account.state === "signed-in" ? <section className="account-card account-page-prompt"><div><p className="eyebrow">ALREADY SIGNED IN</p><h2>Your account is ready</h2><p>View your processed ranges and personal bests.</p></div><Link className="button button-primary" to="/account">View account</Link></section> :
      <AccountView state={account.state} error={account.error}/>}
  </div>;
}

export function LeaderboardPageView({ leaderboard = { state: "not-ready", rows: [] }, onRetry }) {
  return <div className="page-container route-page leaderboard-page">
    <h1 className="visually-hidden">Volunteer leaderboard</h1>
    <LeaderboardView {...leaderboard} onRetry={onRetry}/>
  </div>;
}
