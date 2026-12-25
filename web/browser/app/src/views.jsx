import React from "react";
import { MeshvatarAvatar } from "./meshvatar-avatar.jsx";
import { ProfilePrivacySettingsView, contributorProfilePath } from "./contributor-profile.jsx";
import { Link, NavLink, useLocation } from "react-router-dom";
import { formatFullRangeEstimate } from "./controllers/range-estimate.js";
import { copyTextToClipboard } from "./controllers/error-diagnostic.js";
import { initialSnapshot, parseProgram, readDebugHistory, saveDebugHistory, EMULATOR_STEP_LIMIT } from "./controllers/program-emulator.js";
import { parseJsonApiResponse } from "./controllers/api-response-log.js";
import { parseGeneralizationInput } from "./controllers/generalization-input.js";
import { buildGeneralization, patternText } from "./controllers/generalization-pattern.js";
import { encodeProgramId } from "../../candidate-range.js";
import { ApiError, DevMagicLinkRequest, DevMagicLinkResponse } from "../../protobuf-api.js";
import { readSavedRunConfiguration, saveRunConfiguration } from "../../run-configuration-storage.js";

function ErrorDiagnosticCopy({ diagnostic }) {
  const [copyStatus, setCopyStatus] = React.useState("");
  if (!diagnostic) return null;
  return <div className="error-diagnostic-copy"><button className="button button-quiet" type="button" onClick={async () => {
    const copied = await copyTextToClipboard(diagnostic);
    setCopyStatus(copied ? "Diagnostic hex copied." : "Copy was blocked. Select the diagnostic below to copy it.");
  }}>Copy diagnostic hex</button><span role="status" aria-live="polite">{copyStatus}</span>{copyStatus.includes("Select the diagnostic") && <code className="error-diagnostic-value" tabIndex="0">{diagnostic}</code>}</div>;
}

// The emulator keeps every step but shows a limited number of rows at once. Runs
// start one instruction at a time, then speed up for long programs.
const EMULATOR_VISIBLE_STATES = 500;
const EMULATOR_SINGLE_STEPS = 200;
const EMULATOR_BATCH_STEPS = 500;

function GeneralizationInfo({ title, children }) {
  const id = `generalization-info-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  return <details className="generalization-info">
    <summary aria-label={`Explain ${title}`} aria-controls={id}><span aria-hidden="true">i</span></summary>
    <span id={id} className="generalization-info-content" role="tooltip">{children}</span>
  </details>;
}

function useWakeLockWhile(active) {
  const activeRef = React.useRef(active);
  const lockRef = React.useRef(null);
  const pendingRef = React.useRef(false);
  const mountedRef = React.useRef(false);
  const [status, setStatus] = React.useState(active ? "requesting" : "inactive");
  const updateStatus = React.useCallback(next => { if (mountedRef.current) setStatus(next); }, []);
  const supported = typeof navigator !== "undefined" && typeof navigator.wakeLock?.request === "function";
  const release = React.useCallback((nextStatus = "inactive") => {
    activeRef.current = false;
    const lock = lockRef.current;
    lockRef.current = null;
    if (lock) void lock.release().catch(() => {});
    updateStatus(nextStatus);
  }, [updateStatus]);
  const acquire = React.useCallback(async () => {
    if (!activeRef.current) return;
    if (!supported) { updateStatus("unsupported"); return; }
    if (document.visibilityState !== "visible") { updateStatus("hidden"); return; }
    if (pendingRef.current || lockRef.current) return;
    pendingRef.current = true;
    updateStatus("requesting");
    try {
      const lock = await navigator.wakeLock.request("screen");
      if (!activeRef.current || document.visibilityState !== "visible") {
        await lock.release();
        if (activeRef.current) updateStatus("hidden");
        return;
      }
      lockRef.current = lock;
      updateStatus("active");
      lock.addEventListener("release", () => {
        if (lockRef.current === lock) lockRef.current = null;
        if (activeRef.current && document.visibilityState === "visible") void acquire();
        else if (activeRef.current) updateStatus("hidden");
      }, { once: true });
    } catch {
      if (activeRef.current) updateStatus("unavailable");
    } finally {
      pendingRef.current = false;
    }
  }, [supported, updateStatus]);
  const begin = React.useCallback(() => {
    activeRef.current = true;
    updateStatus("requesting");
    void acquire();
  }, [acquire, updateStatus]);
  React.useEffect(() => {
    mountedRef.current = true;
    activeRef.current = active;
    if (active) void acquire();
    else release();
    return () => { mountedRef.current = false; };
  }, [active, acquire, release]);
  React.useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible" && activeRef.current) void acquire();
      else if (activeRef.current) updateStatus("hidden");
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      release();
    };
  }, [acquire, release, updateStatus]);
  return { begin, status };
}

export function AppShell({ account, leaderboard = { state: "loading", rows: [] }, personalWinners = { state: "hidden", rows: [] }, onSignOut, liveRun = { available: false, state: "idle" }, adminOverview, children }) {
  const location = useLocation();
  const [moreOpen, setMoreOpen] = React.useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = React.useState(false);
  const accountMenuRef = React.useRef(null);
  React.useEffect(() => { setMoreOpen(false); setAccountMenuOpen(false); }, [location.pathname]);
  React.useEffect(() => {
    if (!accountMenuOpen) return undefined;
    const onKeyDown = event => { if (event.key === "Escape") setAccountMenuOpen(false); };
    const onPointerDown = event => { if (!accountMenuRef.current?.contains(event.target)) setAccountMenuOpen(false); };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => { window.removeEventListener("keydown", onKeyDown); document.removeEventListener("pointerdown", onPointerDown); };
  }, [accountMenuOpen]);
  const hasLiveRun = liveRun.available && liveRun.state !== "idle";
  const moreSectionActive = location.pathname.startsWith("/contributors/") || ["/device", "/leaderboard", "/emulator", "/generalize", "/account", "/login", "/admin/campaign-operations", "/admin/trust-review"].includes(location.pathname);
  const canOpenAdmin = account?.state === "signed-in" && adminOverview?.principal?.role === "administrator";
  const ownContribution = account?.robohashId && leaderboard?.state === "ready"
    ? leaderboard.rows.find(row => row.robohashId === account.robohashId) : undefined;
  const longestProgramLength = personalWinners?.state === "ready" && personalWinners.rows.length
    ? Math.max(...personalWinners.rows.map(row => row.programLength)) : undefined;
  const accountCredits = ownContribution?.lifetime?.total;
  const accountTitle = account?.user?.name || account?.user?.email || "Your account";
  return <div className="site-shell" data-account-state={account?.state ?? "loading"}>
    <header className={`topbar${accountMenuOpen ? " account-menu-open" : ""}`}>
      <Link className="brand" to="/" aria-label="4917 volunteer search home"><img className="brand-mark" src="/brand-mark.svg" alt="" /><span>Search volunteers</span></Link>
      <nav aria-label="Main navigation">
        <NavLink to="/" end>Campaign</NavLink>
        <NavLink to="/run-configuration">Run setup</NavLink>
        <NavLink to="/device">Device &amp; speed</NavLink>
        {liveRun.available && <NavLink to="/live-run">{liveRun.state === "paused" ? "Run paused" : liveRun.state === "scheduled" ? "Scheduled run" : "Live run"}</NavLink>}
        <NavLink to="/leaderboard">Leaderboard</NavLink>
        <NavLink to="/emulator">Program emulator</NavLink>
        <NavLink to="/generalize">Generalize</NavLink>
        {account?.state === "signed-in" && <NavLink to="/account">Account</NavLink>}
        {canOpenAdmin && <NavLink to="/admin/campaign-operations">Administration</NavLink>}
      </nav>
      <div className="account-nav" ref={accountMenuRef}>
        {account?.state === "signed-in" ? <>
          <button className="account-menu-trigger" type="button" aria-label={`Open account menu for ${accountTitle}`} aria-expanded={accountMenuOpen} aria-controls="signed-in-contributor-menu" onClick={() => setAccountMenuOpen(open => !open)}>
            <MeshvatarAvatar seed={account.robohashId} className="account-avatar"/>
            <span className="account-trigger-copy"><strong>{account.user?.name || "Account"}</strong><small>Contributor</small></span><span className="account-trigger-chevron" aria-hidden="true">⌄</span>
          </button>
          {accountMenuOpen && <>
            <button className="contributor-menu-backdrop" type="button" aria-label="Close account menu" onClick={() => setAccountMenuOpen(false)}/>
            <section className="contributor-menu" id="signed-in-contributor-menu" aria-label="Your contributor card">
              <button className="contributor-menu-close" type="button" aria-label="Close account menu" onClick={() => setAccountMenuOpen(false)}>×</button>
              <div className="contributor-menu-profile">
                <MeshvatarAvatar seed={account.robohashId} className="contributor-menu-avatar"/>
                <div className="contributor-menu-identity"><strong>Your contribution</strong><span>{accountTitle}</span><small>{account.aliasSelected ? account.alias : account.alias ? `${account.alias} · hidden from leaderboard` : "No alias selected · contributions are uncredited"}</small></div>
              </div>
              <div className="contributor-menu-stats" aria-label="Contribution summary">
                <div><strong>{accountCredits && /^(0|[1-9][0-9]*)$/.test(accountCredits) ? BigInt(accountCredits).toLocaleString() : "—"}</strong><span>Lifetime contribution credits</span></div>
                <div><strong>{longestProgramLength ? `${longestProgramLength} nibble${longestProgramLength === 1 ? "" : "s"}` : "—"}</strong><span>Longest program found</span></div>
              </div>
              {!ownContribution && !longestProgramLength && <p className="contributor-menu-note">Your contribution summary will appear here when it is available.</p>}
              <div className="contributor-menu-actions">
                <Link className="contributor-menu-link" to="/account" onClick={() => setAccountMenuOpen(false)}><span className="contributor-menu-glyph" aria-hidden="true">◉</span><span>Account &amp; results</span><span className="contributor-menu-arrow" aria-hidden="true">›</span></Link>
                {account.robohashId && <Link className="contributor-menu-link" to={contributorProfilePath(account.robohashId)} onClick={() => setAccountMenuOpen(false)}><span className="contributor-menu-glyph" aria-hidden="true">☺</span><span>View my profile</span><span className="contributor-menu-arrow" aria-hidden="true">›</span></Link>}
                <Link className="contributor-menu-link" to="/leaderboard" onClick={() => setAccountMenuOpen(false)}><span className="contributor-menu-glyph" aria-hidden="true">↗</span><span>Volunteer leaderboard</span><span className="contributor-menu-arrow" aria-hidden="true">›</span></Link>
                {account.signOutError && <p className="contributor-menu-error" role="alert">{account.signOutError}</p>}
                <button className="contributor-menu-link contributor-menu-signout" type="button" disabled={account.signingOut} onClick={() => { setAccountMenuOpen(false); onSignOut(); }}><span className="contributor-menu-glyph" aria-hidden="true">↪</span><span>{account.signingOut ? "Signing out…" : "Sign out"}</span></button>
              </div>
              <p className="contributor-menu-footnote">Your RoboHash avatar stays the same if you choose an alias later.</p>
            </section>
          </>}
        </> :
          <Link className="button button-quiet account-header-action" to="/login">Sign in / create account</Link>}
      </div>
    </header>
    <nav className="mobile-dock" aria-label="Mobile navigation">
      <NavLink to="/" end className={({ isActive }) => `mobile-dock-link${isActive ? " active" : ""}`}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z"/></svg><span>Campaign</span></NavLink>
      <NavLink to="/run-configuration" className={({ isActive }) => `mobile-dock-link${isActive ? " active" : ""}`}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="8" cy="18" r="2"/></svg><span>Run</span></NavLink>
      <NavLink to="/live-run" className={({ isActive }) => `mobile-dock-link${isActive ? " active" : ""}`} aria-label={hasLiveRun ? `Live run, ${liveRun.state}` : "Live run"}><span className={`mobile-dock-live-icon${hasLiveRun ? " has-live-run" : ""}`} aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 13h4l3-8 4 14 3-6h2"/></svg></span><span>Live</span></NavLink>
      <button className={`mobile-dock-link mobile-dock-more${moreOpen || moreSectionActive ? " active" : ""}`} type="button" aria-expanded={moreOpen} aria-controls="mobile-more-panel" onClick={() => setMoreOpen(open => !open)}><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg><span>More</span></button>
      {moreOpen && <><button className="mobile-dock-backdrop" type="button" aria-label="Close more menu" onClick={() => setMoreOpen(false)}/><div className="mobile-more-panel" id="mobile-more-panel">
        <p className="mobile-more-heading">Explore</p>
        <NavLink to="/device" className={({ isActive }) => `mobile-more-link${isActive ? " active" : ""}`}><span>Device &amp; speed</span><span aria-hidden="true">↗</span></NavLink>
        <NavLink to="/leaderboard" className={({ isActive }) => `mobile-more-link${isActive ? " active" : ""}`}><span>Leaderboard</span><span aria-hidden="true">↗</span></NavLink>
        <NavLink to="/emulator" className={({ isActive }) => `mobile-more-link${isActive ? " active" : ""}`}><span>Program emulator</span><span aria-hidden="true">↗</span></NavLink>
        <NavLink to="/generalize" className={({ isActive }) => `mobile-more-link${isActive ? " active" : ""}`}><span>Generalize</span><span aria-hidden="true">↗</span></NavLink>
        {canOpenAdmin && <><NavLink to="/admin/campaign-operations" className={({ isActive }) => `mobile-more-link${isActive ? " active" : ""}`}><span>Campaign operations</span><span aria-hidden="true">↗</span></NavLink><NavLink to="/admin/trust-review" className={({ isActive }) => `mobile-more-link${isActive ? " active" : ""}`}><span>Trust &amp; review</span><span aria-hidden="true">↗</span></NavLink></>}
        {account?.state === "signed-in" ? <><NavLink to="/account" className={({ isActive }) => `mobile-more-link${isActive ? " active" : ""}`}><span>Account</span><span aria-hidden="true">↗</span></NavLink><button className="mobile-more-link mobile-more-signout" type="button" disabled={account.signingOut} onClick={() => { setMoreOpen(false); onSignOut(); }}>{account.signingOut ? "Signing out…" : "Sign out"}</button></> : <Link className="mobile-more-link" to="/login">Sign in / create account<span aria-hidden="true">↗</span></Link>}
      </div></>}
    </nav>
    <main id="top">{children}</main>
    <footer className="footer"><span>4917 volunteer search</span><span>Work stays in your browser until a complete candidate range is ready to submit.</span></footer>
  </div>;
}

export function ProgramEmulatorPageView({ account = { state: "guest" }, publicWinners = { state: "loading", rows: [] }, personalWinners = { state: "hidden", rows: [] }, onRetryPersonalWinners = () => {}, onRetryPublicWinners = () => {} }) {
  const [input, setInput] = React.useState("");
  const [loaded, setLoaded] = React.useState(null);
  const [state, setState] = React.useState(null);
  const [selected, setSelected] = React.useState(0);
  const [running, setRunning] = React.useState(false);
  const [cycle, setCycle] = React.useState(null);
  // The first trace row to show, or null to follow the newest.
  const [windowStart, setWindowStart] = React.useState(null);
  const [cyclePointers, setCyclePointers] = React.useState({ tortoiseIndex: 0, hareIndex: 0 });
  const [tab, setTab] = React.useState("trace");
  const [history, setHistory] = React.useState(() => readDebugHistory());
  const [saveMessage, setSaveMessage] = React.useState("");
  const [error, setError] = React.useState(() => new URLSearchParams(window.location.search).has("error")
    ? "That sign-in link is invalid, expired, or already used. Request a new link and try again."
    : "");
  const worker = React.useRef(null);
  const currentRef = React.useRef(null), traceRef = React.useRef([]), outputRef = React.useRef([]), busyRef = React.useRef(false), runningRef = React.useRef(false), stepRef = React.useRef(null);
  const parsed = parseProgram(input);
  const emulatorParams = new URLSearchParams(window.location.search);
  const requestedProgram = emulatorParams.get("program");
  const trace = traceRef.current, output = outputRef.current;
  const snapshotAt = index => index === 0 ? state?.initial ?? null : trace[index - 1]?.after ?? null;
  const shown = snapshotAt(Math.min(selected, trace.length));
  const tortoiseSnapshot = snapshotAt(cyclePointers.tortoiseIndex);
  const hareSnapshot = snapshotAt(cyclePointers.hareIndex);
  const stateCount = trace.length + 1;
  const firstShown = Math.max(0, Math.min(windowStart ?? stateCount, stateCount - EMULATOR_VISIBLE_STATES));
  const lastShown = Math.min(stateCount, firstShown + EMULATOR_VISIBLE_STATES) - 1;
  const firstShownRow = Math.max(0, firstShown - 1);
  const goToStep = value => {
    const target = Math.max(0, Math.min(trace.length, Math.trunc(Number(value)) || 0));
    setSelected(target); setWindowStart(Math.max(0, target - 10));
  };
  const resetRun = (program, source = null) => {
    const p = typeof program === "string" ? parseProgram(program) : program;
    if (p.error) { setError(p.error); return; }
    worker.current?.terminate(); worker.current = null; busyRef.current=false; runningRef.current=false;
    const initial = initialSnapshot(p.memory);
    currentRef.current = initial; traceRef.current = []; outputRef.current = [];
    setInput(p.nibbles); setLoaded({ ...p, source }); setState({ initial, current: initial, source }); setSelected(0); setWindowStart(null); setCycle(null); setCyclePointers({ tortoiseIndex: 0, hareIndex: 0 }); setError(""); setRunning(false);
    const activeWorker = new Worker(new URL("./controllers/program-emulator.worker.js", import.meta.url), { type: "module" });
    worker.current = activeWorker;
    activeWorker.onmessage = ({ data }) => {
      if (worker.current !== activeWorker) return;
      busyRef.current = false;
      if (data.error) { const failed={...currentRef.current,status:"error"};currentRef.current=failed;setState(s=>({...s,current:failed}));setError(data.error); runningRef.current=false; setRunning(false); return; }
      for (const row of data.rows) {
        traceRef.current.push(row);
        if (row.emitted !== null) outputRef.current.push(row.emitted);
      }
      const hareIndex = traceRef.current.length;
      const pointers = { tortoiseIndex: Math.floor(hareIndex / 2), hareIndex };
      const after = traceRef.current.at(-1).after;
      setCyclePointers(pointers); setSelected(hareIndex); setWindowStart(null);
      if (after.status === "cycled") setCycle(pointers);
      currentRef.current = after; setState(s => ({ ...s, current: after }));
      if (after.status !== "running") { runningRef.current=false; setRunning(false); }
      else if (runningRef.current) window.setTimeout(() => stepRef.current?.(traceRef.current.length < EMULATOR_SINGLE_STEPS ? 1 : EMULATOR_BATCH_STEPS), 0);
    };
    activeWorker.onerror = event => { if(worker.current!==activeWorker)return;const failed={...currentRef.current,status:"error"};currentRef.current=failed;setState(s=>({...s,current:failed}));setError(event.message||"Emulator worker failed.");runningRef.current=false;setRunning(false); };
    activeWorker.postMessage({ type: "load", memory: p.memory });
  };
  React.useEffect(() => {
    if (!requestedProgram) return;
    const program = parseProgram(requestedProgram);
    if (program.error) { setError("The leaderboard link contains an invalid program."); return; }
    if (loaded?.nibbles === program.nibbles) return;
    resetRun(program, {
      label: emulatorParams.get("label") || "Leaderboard winner",
      ...(emulatorParams.get("outputScore") ? { outputScore: emulatorParams.get("outputScore") } : {}),
      ...(emulatorParams.get("candidateId") ? { candidateId: emulatorParams.get("candidateId") } : {}),
      ...(emulatorParams.get("candidateRange") ? { candidateRange: emulatorParams.get("candidateRange") } : {}),
      ...(emulatorParams.get("semanticsRevision") ? { semanticsRevision: emulatorParams.get("semanticsRevision") } : {}),
      ...(emulatorParams.get("contributors") ? { alias: emulatorParams.get("contributors") } : {}),
    });
  }, [requestedProgram, loaded?.nibbles]);
  const step = (count = 1) => {
    const current = currentRef.current, rows = traceRef.current;
    if (!current || current.status !== "running" || busyRef.current) { runningRef.current=false; setRunning(false); return; }
    if (rows.length >= EMULATOR_STEP_LIMIT) { const limited={...current,status:"step-limit"}; currentRef.current=limited; setState(s=>({...s,current:limited}));  runningRef.current=false; setRunning(false); return; }
    if (!rows.length) { const ok = saveDebugHistory(loaded.nibbles, loaded.source); setHistory(readDebugHistory()); setSaveMessage(ok ? "Saved locally on this device." : "Local history could not be saved; execution is unaffected."); }
    busyRef.current=true; worker.current?.postMessage({ type: "advance", count: Math.min(count, EMULATOR_STEP_LIMIT - rows.length) });
  };
  stepRef.current=step;
  React.useEffect(() => { runningRef.current=running; if(running) stepRef.current?.(); }, [running]);
  React.useEffect(() => () => { runningRef.current=false; worker.current?.terminate(); }, []);
  const loadHistory = item => resetRun(item.nibbles, item.source ?? { label: "Recently debugged on this device" });
  return <section className="page-section emulator-page"><p className="eyebrow">INSPECT A 4917 PROGRAM</p><h1>Program emulator</h1>
    <div className="emulator-editor"><label htmlFor="emulator-program">Program nibbles</label><textarea id="emulator-program" value={input} onChange={e => { const value=e.target.value; setInput(value); const edited=parseProgram(value); if (loaded && edited.nibbles && edited.nibbles !== loaded.nibbles) resetRun(edited,{ label: "Edited copy" }); }} placeholder="8A 30 or 1, 8, 10, 14" rows="2"/><div className="emulator-input-meta"><span>{parsed.nibbles ? `${parsed.length} nibbles · ${parsed.nibbles}` : "Hex digits (0–F), or comma-separated values (0–15)"}</span><button className="button button-primary" disabled={!!parsed.error} onClick={() => resetRun(parsed, { label: "Custom program" })}>Load program</button></div>{parsed.error && input.length > 0 && <p className="inline-error" role="alert">{parsed.error}</p>}</div>
    {loaded && <p className="emulator-provenance"><strong>{loaded.source?.label ?? "Custom program"}</strong> · {loaded.length} nibbles{loaded.source?.outputScore ? ` · score ${loaded.source.outputScore}` : ""}{loaded.source?.alias ? ` · ${loaded.source.alias}` : ""}{loaded.source?.candidateRange ? ` · range ${loaded.source.candidateRange}` : ""}</p>}
    <div className="emulator-layout"><div className="emulator-machine"><div className="emulator-controls"><button className="button button-primary" onClick={() => step()} disabled={!state || state.current.status !== "running" || running}>Step</button><button className="button" onClick={() => {runningRef.current=true;setRunning(true);}} disabled={!state || state.current.status !== "running" || running}>Run</button><button className="button" onClick={() => {runningRef.current=false;setRunning(false);}} disabled={!running}>Pause</button><button className="button button-quiet" onClick={() => loaded && resetRun(loaded, loaded.source)} disabled={!loaded}>Reset</button><span role="status">{running ? "Running" : state?.current.status ?? "Ready"}</span></div>
      {state && <div className="cycle-watch" aria-label="Tortoise and hare cycle detection pointers">
        <div><span className="cycle-pointer tortoise">T</span><strong>Tortoise</strong><span>State #{cyclePointers.tortoiseIndex} · PC {tortoiseSnapshot?.pc.toString(16).toUpperCase().padStart(2,"0") ?? "—"}</span></div>
        <div><span className="cycle-pointer hare">H</span><strong>Hare</strong><span>State #{cyclePointers.hareIndex} · PC {hareSnapshot?.pc.toString(16).toUpperCase().padStart(2,"0") ?? "—"}</span></div>
        <p>Each step moves the hare forward one instruction. The tortoise moves forward every second step; their full machine states are compared as the hare advances.</p>
      </div>}
      <div className="emulator-registers"><div><small>PROGRAM COUNTER</small><strong>{shown ? shown.pc.toString(16).toUpperCase().padStart(2,"0") : "—"}</strong></div><div><small>R0</small><strong>{shown?.r0 ?? "—"}</strong></div><div><small>R1</small><strong>{shown?.r1 ?? "—"}</strong></div><div><small>OUTPUT CHARS</small><strong>{shown?.outputCount ?? 0}</strong></div></div>
      <h2>Memory inspector</h2><div className="emulator-memory">{shown?.memory.map((v,i) => <div key={i} className={`${i === shown.pc ? "active" : ""} ${i === ((shown.pc+1)&15) && shown.memory[shown.pc] >= 8 ? "operand" : ""}`}><small>{i.toString(16).toUpperCase().padStart(2,"0")}</small><strong>{v.toString(16).toUpperCase()}</strong></div>)}</div>
      </div><aside className="emulator-history"><h2>Recently debugged on this device</h2><p>Stored locally in this browser. Your history is not synced to your account.</p>{saveMessage && <p role="status">{saveMessage}</p>}{history.length ? <ul>{history.map(item => <li key={item.nibbles}><button className="text-link" onClick={() => loadHistory(item)}><code>{item.nibbles}</code> · {item.length} nibbles</button><button aria-label={`Remove ${item.nibbles} from history`} onClick={() => { const next=history.filter(x=>x.nibbles!==item.nibbles); try { localStorage.setItem("p18-debugged-programs-v1",JSON.stringify(next)); setHistory(next); } catch { setSaveMessage("Local history could not be updated."); } }}>Remove</button></li>)}</ul> : <p>No programs debugged yet.</p>}<button className="button button-quiet" onClick={() => { try { localStorage.removeItem("p18-debugged-programs-v1"); setHistory([]); setSaveMessage("Local history cleared."); } catch { setSaveMessage("Local history could not be cleared."); } }}>Clear history</button></aside></div>
    <div className="emulator-tabs"><button aria-selected={tab === "trace"} onClick={() => setTab("trace")}>Full trace ({trace.length})</button><button aria-selected={tab === "output"} onClick={() => setTab("output")}>Output ({output.length})</button></div>
    {tab === "output" ? <section className="emulator-output"><h2>Output stream</h2><p>{state?.current.outputCount ?? 0} characters</p><code>{output.map(x => String(x)).join(", ") || "No output yet"}</code></section> : <section className="emulator-trace">
      <h2>Full execution trace</h2>
      <p>Every instruction is retained in order. Select a row to restore that state in the registers and memory inspector. Output shows the cumulative character count; use the Output tab to inspect emitted values.</p>
      <p className="trace-key">PC movement: <span className="pc-step-one">+1 forward</span> · <span className="pc-step-two">+2 forward</span> · <span className="pc-jump">jump</span>. Cycle pointers: <span className="cycle-pointer tortoise">T</span> tortoise · <span className="cycle-pointer hare">H</span> hare. Hover a PC value for its movement type.</p>
      <div className="trace-scroll" role="region" aria-label="Full execution trace table" tabIndex="0"><table className="trace-table">
        <thead><tr><th scope="col">Step</th><th scope="col">Address</th><th scope="col">Instruction</th><th scope="col">Operand</th><th scope="col">R0<br/><small>before / after</small></th><th scope="col">R1<br/><small>before / after</small></th><th scope="col">PC</th><th scope="col">Cumulative output length</th><th scope="col">Memory / event</th></tr></thead>
        <tbody>
          {state && firstShown === 0 && <tr data-cycle-state="0" className={`emulator-trace-row ${selected === 0 ? "selected" : ""} ${cyclePointers.tortoiseIndex === 0 ? "cycle-tortoise" : ""} ${cyclePointers.hareIndex === 0 ? "cycle-hare" : ""} ${cycle && (cycle.tortoiseIndex === 0 || cycle.hareIndex === 0) ? "cycle-match" : ""}`} role="button" tabIndex="0" aria-label={`Initial state · ${cyclePointers.tortoiseIndex === 0 ? "Tortoise · " : ""}${cyclePointers.hareIndex === 0 ? "Hare · " : ""}restore snapshot`} aria-current={selected === 0 ? "step" : undefined} onClick={() => setSelected(0)} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setSelected(0); } }}>
            <td>Initial{cyclePointers.tortoiseIndex === 0 && <> <span className="cycle-marker tortoise">T</span></>}{cyclePointers.hareIndex === 0 && <> <span className="cycle-marker hare">H</span></>}</td><td className="trace-unchanged">—</td><td className="trace-unchanged">—</td><td className="trace-unchanged">—</td><td className="trace-unchanged">{state.initial.r0.toString(16).toUpperCase().padStart(2,"0")}</td><td className="trace-unchanged">{state.initial.r1.toString(16).toUpperCase().padStart(2,"0")}</td><td className="trace-unchanged">{state.initial.pc.toString(16).toUpperCase().padStart(2,"0")}</td><td className="trace-output">0 chars</td><td className="trace-memory">[{state.initial.memory.map(value => value.toString(16).toUpperCase()).join(",")}]</td>
          </tr>}
          {trace.slice(firstShownRow, lastShown).map((row,offset) => {
            const i=firstShownRow+offset, before=snapshotAt(i);
            const delta=(row.after.pc-before.pc+16)&15;
            const movement=delta===1?"advance-one":delta===2?"advance-two":"jump";
            const explanation=delta===1?"Program counter incremented forward by one address":delta===2?"Program counter advanced forward by two addresses":"Program counter jumped to a target";
            const changedCells=row.after.memory.flatMap((value,address)=>value===before.memory[address]?[]:[`${address.toString(16).toUpperCase()}:${value.toString(16).toUpperCase()}`]);
            const memoryEvent=changedCells.length?changedCells.join(" · "):row.after.status==="halted"?"HALT":"—";
            const hex=value=>value.toString(16).toUpperCase().padStart(2,"0");
            const stateIndex = i + 1;
            return <tr key={i} data-cycle-state={stateIndex} className={`emulator-trace-row ${selected===stateIndex?"selected":""} ${cyclePointers.tortoiseIndex === stateIndex ? "cycle-tortoise" : ""} ${cyclePointers.hareIndex === stateIndex ? "cycle-hare" : ""} ${cycle && (cycle.tortoiseIndex === stateIndex || cycle.hareIndex === stateIndex) ? "cycle-match" : ""}`} role="button" tabIndex="0" aria-label={`Step ${String(i+1).padStart(2,"0")}: ${row.mnemonic} at ${hex(row.address)}${cyclePointers.tortoiseIndex === stateIndex ? " · Tortoise pointer" : ""}${cyclePointers.hareIndex === stateIndex ? " · Hare pointer" : ""} · restore state after instruction`} aria-current={selected===stateIndex?"step":undefined} onClick={() => setSelected(stateIndex)} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setSelected(stateIndex); } }}>
              <td>{String(i+1).padStart(2,"0")}{cyclePointers.tortoiseIndex === stateIndex && <> <span className="cycle-marker tortoise">T</span></>}{cyclePointers.hareIndex === stateIndex && <> <span className="cycle-marker hare">H</span></>}</td><td>{hex(row.address)}</td><td className="trace-instruction">{row.mnemonic}</td><td className={row.operand===null?"trace-unchanged":"trace-operand"}>{row.operand===null?"—":hex(row.operand)}</td>
              <td>{before.r0===row.after.r0?<span className="trace-unchanged">{hex(row.after.r0)}</span>:<><span className="trace-before">{hex(before.r0)}</span> <span className="trace-after changed">{hex(row.after.r0)}</span></>}</td>
              <td>{before.r1===row.after.r1?<span className="trace-unchanged">{hex(row.after.r1)}</span>:<><span className="trace-before">{hex(before.r1)}</span> <span className="trace-after changed">{hex(row.after.r1)}</span></>}</td>
              <td>{delta===1||delta===2?<span className={`trace-pc ${movement}`} title={explanation} aria-label={`${explanation}: ${before.pc} to ${row.after.pc}`}>{hex(row.after.pc)}</span>:<span className="trace-pc pc-jump" title={explanation} aria-label={`${explanation}: ${before.pc} to ${row.after.pc}`}><span className="trace-before">{hex(before.pc)}</span> → {hex(row.after.pc)}</span>}</td>
              <td className="trace-output">{row.after.outputCount.toLocaleString()} chars</td><td className={memoryEvent==="—"?"trace-unchanged":"trace-memory"}>{memoryEvent}</td>
            </tr>;
          })}
        </tbody>
      </table></div>
      {stateCount > EMULATOR_VISIBLE_STATES && <div className="trace-window" role="group" aria-label="Trace rows shown">
        <span>Showing states {firstShown.toLocaleString()}–{lastShown.toLocaleString()} of {trace.length.toLocaleString()}</span>
        <button className="button button-quiet" disabled={running || firstShown === 0} onClick={() => setWindowStart(Math.max(0, firstShown - EMULATOR_VISIBLE_STATES))}>Earlier</button>
        <button className="button button-quiet" disabled={running || lastShown === trace.length} onClick={() => setWindowStart(firstShown + EMULATOR_VISIBLE_STATES)}>Later</button>
        <form onSubmit={event => { event.preventDefault(); goToStep(new FormData(event.currentTarget).get("step")); }}><label>Step <input name="step" type="number" min="0" max={trace.length} defaultValue={0} disabled={running}/></label><button className="button button-quiet" disabled={running}>Go</button></form>
      </div>}
      <div className="trace-status"><span>Initial snapshot + every executed instruction</span><span>{trace.length} executed steps · {(state?.current.status ?? "READY").toUpperCase()}</span></div>
      {cycle && <section className="cycle-detection" role="status" aria-label="Detected cycle">
        <h3>Cycle detected</h3>
        <p>The tortoise and hare met: their full machine states are equal. Output count does not affect cycle detection.</p>
        <div className="cycle-states">
          {[{ label: `Tortoise · state #${cycle.tortoiseIndex}`, snapshot: snapshotAt(cycle.tortoiseIndex) }, { label: `Hare · state #${cycle.hareIndex}`, snapshot: snapshotAt(cycle.hareIndex) }].map(({ label, snapshot }, index) => <React.Fragment key={label}>
            {index === 1 && <span className="cycle-equals" aria-label="equals">=</span>}
            <article className="cycle-state">
              <h4>{label}</h4><code>PC {snapshot.pc.toString(16).toUpperCase().padStart(2,"0")} · R0 {snapshot.r0.toString(16).toUpperCase().padStart(2,"0")} · R1 {snapshot.r1.toString(16).toUpperCase().padStart(2,"0")}</code>
              <small>Memory: {snapshot.memory.map(value => value.toString(16).toUpperCase()).join("")}</small>
            </article>
          </React.Fragment>)}
        </div>
      </section>}
      {state?.current.status === "step-limit" && <p role="alert">Step limit reached ({EMULATOR_STEP_LIMIT.toLocaleString()} steps). Reset to start a new trace.</p>}{error && <p role="status">{error}</p>}
    </section>}
    <details><summary>Load example</summary><h2>Notable published examples</h2><p>These are a bounded selection of validated public winner records, not a full archive. <Link to="/leaderboard">Browse the contribution leaderboard</Link>.</p>{publicWinners.state === "loading" && <p role="status">Loading published examples…</p>}{publicWinners.state === "not-ready" && <p>Public winner examples are not available yet.</p>}{["error","unavailable"].includes(publicWinners.state) && <p role="alert">Public examples could not be loaded. <button className="text-link" onClick={onRetryPublicWinners}>Retry</button></p>}{publicWinners.state === "empty" && <p>No validated public winner examples are available.</p>}{publicWinners.state === "ready" && <ul>{publicWinners.rows.map((record,i) => <li className="public-winner-row" key={`${record.robohashId}-${record.programLength}-${record.candidateId}`}><MeshvatarAvatar seed={record.robohashId} className="robohash-avatar"/><button className="text-link" onClick={() => resetRun(record.program,{label:"Public leaderboard",alias:record.alias,outputScore:record.outputLength,contributionRank:record.contributionRank,candidateRange:`${record.candidateRange.startId}–${record.candidateRange.endId}`,candidateId:record.candidateId,semanticsRevision:record.semanticsRevision})}><code>{record.program}</code> · {record.programLength} nibbles · score {record.outputLength} · {record.alias}{record.aliasSelected ? "" : " · uncredited"} (rank {record.contributionRank}) · candidates {record.candidateRange.startId}–{record.candidateRange.endId}</button></li>)}</ul>}{account.state === "signed-in" ? <><h2>My best programs</h2>{personalWinners.state === "loading" && <p role="status">Loading your best programs…</p>}{personalWinners.state === "unavailable" && <p>Your personal winner records are not available right now. <button className="text-link" onClick={onRetryPersonalWinners}>Retry</button></p>}{personalWinners.state === "error" && <p role="alert">Your personal best programs could not be loaded. <button className="text-link" onClick={onRetryPersonalWinners}>Retry</button></p>}{personalWinners.state === "empty" && <p>No personal best programs have been recorded yet.</p>}{personalWinners.state === "ready" && <ul>{personalWinners.rows.map(record => <li key={record.programLength}><button className="text-link" onClick={() => resetRun(record.program,{label:"Personal best",outputScore:record.outputLength,candidateRange:`${record.candidateRange.startId}–${record.candidateRange.endId}`,candidateId:record.candidateId,semanticsRevision:record.semanticsRevision})}><code>{record.program}</code> · {record.programLength} nibbles · score {record.outputLength} · candidates {record.candidateRange.startId}–{record.candidateRange.endId}</button></li>)}</ul>}</> : account.state !== "loading" && <p><Link to="/login">Sign in</Link> to view personal best programs.</p>}</details>
  </section>;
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

export function DeviceCheckView({ state = "idle", result = null, error = "", diagnostic = "", restoredFromStorage = false, speedTest = { state: "idle" }, onCheck = () => {}, onCancel = () => {}, onSpeedTest = () => {}, onSpeedTestCancel = () => {} }) {
  const checking = state === "checking";
  const speedRunning = speedTest.state === "running";
  const { begin: beginSpeedTestWakeLock } = useWakeLockWhile(speedRunning);
  const speedResult = speedTest.result;
  const recommendation = speedResult?.recommendedBackend;
  const winningResult = recommendation === "gpu" ? speedResult?.gpu
    : speedResult?.fastestCpuBackend === "cpu-multicore" ? speedResult?.cpuMulticore : speedResult?.cpu;
  const winningRangeEstimate = winningResult?.rate ? formatFullRangeEstimate(winningResult.rate) : null;
  const rateView = (label, value) => <div className={`speed-test-backend${value?.rate ? "" : " calibration-unavailable"}`}><span>{label} · {value?.rate ? `${Math.round(value.elapsedSeconds)} seconds · ${value.sampleKind ?? `length-${value.length} sample`}` : "unavailable"}</span><strong>{value?.rate ? `${value.rate.toLocaleString()} candidates/s` : "Unavailable"}</strong>{value?.rate ? <small>Estimated full 9-nibble range: {formatFullRangeEstimate(value.rate)}</small> : <><p>{value?.reason || "This evaluator could not complete the speed test."}</p><ErrorDiagnosticCopy diagnostic={value?.diagnostic}/></>}<SpeedRateChart title={`${label} throughput`} history={value?.history}/></div>;
  const cpuAvailable = result?.cpu?.available;
  const gpuAvailable = result?.gpu?.available;
  const capabilityLabel = available => available === undefined ? "Not checked" : available ? "Ready" : "Unavailable";
  const currentBackend = speedTest.progress?.backend;
  const historyFor = backend => speedTest.histories?.[backend] ?? (backend === "webgpu" ? speedResult?.gpu?.history : backend === "cpu" ? speedResult?.cpu?.history : speedResult?.cpuMulticore?.history) ?? [];
  const hasHistory = backend => historyFor(backend).length > 0;
  const phaseLabel = backend => !backend ? "Preparing evaluator" : backend === "webgpu" ? "WebGPU" : backend === "cpu-multicore" ? `WASM · ${speedTest.progress?.workerCount ?? speedResult?.cpuWorkers ?? "multi"} workers` : "WASM · 1 worker";
  const progressRow = (backend, label) => {
    const active = speedRunning && currentBackend === backend;
    const done = hasHistory(backend) && !active;
    const history = historyFor(backend);
    return <div className={`speed-phase-row${active ? " is-active" : ""}${done ? " is-done" : ""}`} key={backend}>
      <span className="speed-phase-mark" aria-hidden="true">{done ? "✓" : active ? "●" : "·"}</span>
      <span className="speed-phase-name">{label}</span>
      <span className="speed-phase-state">{active ? `${Math.floor(speedTest.progress?.measuredSeconds ?? 0)} / ${speedTest.progress?.durationSeconds ?? 30}s` : done ? "Measured" : speedRunning ? "Up next" : "Ready"}</span>
      {Number.isFinite(history.at(-1)?.candidatesPerSecond) && <small>{history.at(-1).candidatesPerSecond.toLocaleString()} candidates/s</small>}
    </div>;
  };
  const bannerHeading = checking ? "Checking this browser" : state === "error" ? "The device check needs attention" : state === "complete" ? (cpuAvailable || gpuAvailable ? "Your browser is ready to help" : "No evaluator could start") : "Get your browser ready";
  const bannerCopy = checking
    ? "Checking whether this browser can start the CPU and GPU evaluators."
    : state === "error"
      ? "The quick check did not complete. Review the details below; the speed comparison remains available."
      : state === "complete"
        ? cpuAvailable || gpuAvailable
          ? `At least one evaluator is ready. CPU is ${capabilityLabel(cpuAvailable).toLowerCase()}; WebGPU is ${capabilityLabel(gpuAvailable).toLowerCase()}. Compare their speed before starting a run.`
          : "This browser may not be able to contribute until an evaluator is available. See the details below."
        : "A quick check shows which evaluators this browser supports. You can also compare speed before starting a run.";
  return <section className={`device-page device-state-${state}`} aria-labelledby="device-heading">
    <header className="device-page-heading">
      <div><p className="eyebrow">DEVICE DIAGNOSTICS</p><h2 id="device-heading">Device check &amp; speed test</h2><p>Check support and compare real search speed. These checks never reserve campaign work.</p></div>
    </header>
    <section className={`device-ready-banner${state === "error" || (state === "complete" && !cpuAvailable && !gpuAvailable) ? " has-issue" : ""}`} aria-live="polite">
      <span className="device-ready-icon" aria-hidden="true">{checking ? "…" : state === "error" || (state === "complete" && !cpuAvailable && !gpuAvailable) ? "!" : state === "complete" ? "✓" : "○"}</span>
      <div className="device-ready-copy"><p className="eyebrow">{state === "complete" ? restoredFromStorage ? "PREVIOUS DEVICE CHECK" : "DEVICE STATUS" : "OPTIONAL DEVICE CHECK"}</p><h3>{bannerHeading}</h3><p>{bannerCopy}</p>
        <div className="device-capabilities" aria-label="Evaluator availability"><span className={cpuAvailable === false ? "unavailable" : cpuAvailable ? "available" : "unknown"}>CPU · WASM <b>{capabilityLabel(cpuAvailable)}</b></span><span className={gpuAvailable === false ? "unavailable" : gpuAvailable ? "available" : "unknown"}>WebGPU <b>{capabilityLabel(gpuAvailable)}</b></span></div>
      </div>
      <div className="device-ready-actions">
        {checking ? <button className="button button-secondary" type="button" onClick={onCancel}>Cancel check</button> : <button className="button button-secondary" type="button" disabled={speedRunning} onClick={onCheck}>{state === "complete" ? "Check again" : "Check my device"}</button>}
        <Link className="button button-quiet" to="/run-configuration">Run setup <span aria-hidden="true">→</span></Link>
      </div>
      {state === "error" && <div className="device-banner-detail" role="alert"><p>{error || "The device check could not complete."}</p><ErrorDiagnosticCopy diagnostic={diagnostic}/></div>}
      {state === "complete" && restoredFromStorage && Number.isFinite(result?.checkedAt) && <p className="device-banner-detail">Showing your previous device check from {new Date(result.checkedAt).toLocaleString()}.</p>}
      {checking && <p className="device-banner-detail inline-status" role="status">Checking whether the WASM and WebGPU evaluators can start…</p>}
      {state === "complete" && result?.environmentNotice && <p className="device-banner-detail environment-notice">{result.environmentNotice}</p>}
      {state === "complete" && !cpuAvailable && result?.cpu && <div className="device-banner-detail" role="status"><p>{result.cpu.reason || "The WASM CPU evaluator could not start."}</p><ErrorDiagnosticCopy diagnostic={result.cpu.diagnostic}/></div>}
      {state === "complete" && gpuAvailable === false && result?.gpu && <div className="device-banner-detail" role="status"><p>WebGPU is unavailable: {result.gpu.reason || "This browser could not start the WebGPU evaluator."}</p><ErrorDiagnosticCopy diagnostic={result.gpu.diagnostic}/></div>}
    </section>
    <section className="speed-test-section" aria-labelledby="speed-test-heading">
      <div className="speed-test-heading-row"><div><p className="eyebrow">OPTIONAL · NO WORK RESERVED</p><h3 id="speed-test-heading">Find your fastest search method</h3><p>Compare WebGPU and CPU speed. The fastest measured evaluator is selected for your next run.</p></div>
        <div className="speed-test-heading-status">{speedRunning ? <span className="speed-live-pill"><i/> Test in progress</span> : speedResult ? <span className="speed-complete-pill">{speedTest.restoredFromStorage ? "Previous comparison" : "Comparison complete"}</span> : <span className="speed-idle-pill">Usually under 90 seconds</span>}</div>
      </div>
      <div className="speed-test-layout">
        <div className="speed-test-main">
          {speedRunning && <div className="speed-test-status" role="status"><strong>{phaseLabel(currentBackend)} speed test</strong><span>{speedTest.progress ? `${Math.floor(speedTest.progress.measuredSeconds)} of ${speedTest.progress.durationSeconds ?? 30} seconds measured` : "Preparing the evaluator…"}</span><span>{speedTest.progress?.rate ? `${speedTest.progress.rate.toLocaleString()} candidates/s in the current sample` : "Keep this page open while the test runs."}</span><div className="speed-progress-track" aria-hidden="true"><i style={{ width: `${Math.min(100, (speedTest.progress?.measuredSeconds ?? 0) / (speedTest.progress?.durationSeconds ?? 30) * 100)}%` }}/></div></div>}
          {!speedRunning && !speedResult && speedTest.state !== "error" && <div className="speed-test-empty"><span aria-hidden="true">↗</span><div><strong>See what this device can do</strong><p>Run a speed comparison to see estimated time per candidate range and a graph for each evaluator.</p></div></div>}
          {speedTest.state === "error" && <div className="device-error" role="alert"><p className="inline-error">The speed test could not complete. {speedTest.error}</p><ErrorDiagnosticCopy diagnostic={speedTest.diagnostic}/></div>}
          {speedRunning && <div className="speed-test-results speed-test-live-charts" aria-label="Live evaluator throughput graphs">
            {hasHistory("webgpu") && <div className="speed-test-backend"><span>WebGPU · {currentBackend === "webgpu" ? "in progress" : "finished"}</span><SpeedRateChart title="WebGPU throughput" history={historyFor("webgpu")}/></div>}
            {hasHistory("cpu") && <div className="speed-test-backend"><span>WASM CPU · 1 worker · {currentBackend === "cpu" ? "in progress" : "finished"}</span><SpeedRateChart title="Single-worker WASM throughput" history={historyFor("cpu")}/></div>}
            {hasHistory("cpu-multicore") && <div className="speed-test-backend"><span>WASM CPU · {speedTest.progress?.workerCount ?? speedResult?.cpuWorkers ?? "configured"} workers · {currentBackend === "cpu-multicore" ? "in progress" : "finished"}</span><SpeedRateChart title="Multicore WASM throughput" history={historyFor("cpu-multicore")}/></div>}
          </div>}
          {speedResult && <div className="speed-test-results" role="status">{speedTest.restoredFromStorage && Number.isFinite(speedResult.savedAt) && <small className="environment-notice">Showing your previous successful comparison from {new Date(speedResult.savedAt).toLocaleString()}.</small>}{rateView("WebGPU", speedResult.gpu)}{rateView("WASM CPU · 1 worker", speedResult.cpu)}{speedResult.cpuMulticore && rateView(`WASM CPU · ${speedResult.cpuWorkers} workers`, speedResult.cpuMulticore)}{recommendation && <p className="speed-test-recommendation">Fastest measured: <strong>{recommendation === "gpu" ? "WebGPU" : speedResult.fastestCpuBackend === "cpu-multicore" ? `WASM CPU · ${speedResult.cpuWorkers} workers` : "WASM CPU · 1 worker"}</strong>. One full 9-nibble candidate range is estimated to take <strong>{winningRangeEstimate}</strong> at that measured speed.</p>}{!recommendation && <p className="inline-error">No evaluator returned a usable speed result, so a run cannot be started.</p>}{speedResult.environmentNotice && <small className="environment-notice">{speedResult.environmentNotice}</small>}</div>}
        </div>
        <aside className="speed-test-side" aria-label="Speed test phases and controls">
          <div className="speed-phase-list">{progressRow("webgpu", "WebGPU")}{progressRow("cpu", "WASM · 1 core")}{(speedTest.histories?.["cpu-multicore"] || speedResult?.cpuMulticore) && progressRow("cpu-multicore", `WASM · ${speedTest.progress?.workerCount ?? speedResult?.cpuWorkers ?? "multi"} cores`)}</div>
          <div className="speed-test-actions">{speedRunning ? <button className="button button-quiet" type="button" onClick={onSpeedTestCancel}>Cancel speed test</button> : <button className="button button-primary" type="button" disabled={checking} onClick={() => { beginSpeedTestWakeLock(); onSpeedTest(); }}>{speedTest.state === "complete" ? "Compare speed again" : "Compare evaluator speed"} <span aria-hidden="true">→</span></button>}
            <span>CPU measurements may stop early when WebGPU is much faster.</span></div>
          <details className="speed-test-explainer"><summary>How this comparison works</summary><p>WebGPU runs first, followed by single-worker and multicore WASM when the device has spare CPU capacity. Multicore uses the configured worker count, or the automatic worker count when the saved run setting is single-worker. CPU phases measure for 10 seconds, then continue to 30 seconds when the result is close to WebGPU. Every phase searches the same length-16 programs, with the same code, as a real run. The timer keeps running between GPU batch reports.</p></details>
        </aside>
      </div>
    </section>
  </section>;
}

export function AccountView({ state = "guest", error = "", user, processedRanges = null, contributionSummary = null, contributionSummaryError = "", bestByProgramLength = [], onSignOut = () => {}, showSignOut = true }) {
  if (state === "loading") return <section className="account-card"><p className="eyebrow">YOUR ACCOUNT</p><p id="account-status" role="status">Checking sign-in…</p></section>;
  if (state === "signed-in") return <section className="account-card account-signed"><div className="account-overview"><p className="eyebrow">YOUR ACCOUNT</p>{user?.email && <div className="account-identity"><span>Signed in as</span><strong>{user.name || user.email}</strong>{user.name && <span className="account-identity-email">{user.email}</span>}<span className="account-verified">Verified email</span></div>}<h3>Individual contribution</h3><p id="account-status" role="status">{contributionSummary ? `We have received your work: ${contributionSummary.validatedRanges.toLocaleString()} ${contributionSummary.validatedRanges === 1 ? "range is" : "ranges are"} validated${contributionSummary.awaitingValidationRanges ? ` and ${contributionSummary.awaitingValidationRanges.toLocaleString()} ${contributionSummary.awaitingValidationRanges === 1 ? "is" : "are"} still being checked` : ""}.` : processedRanges === null ? "Your account is signed in. Individual search stats are not available yet." : "Your accepted search results are credited to this account."}</p><div className="account-metrics" aria-label="Your search results">
    <div><strong>{processedRanges === null ? "—" : processedRanges.toLocaleString()}</strong><span>candidate ranges processed</span></div>
  </div>
  <section className="account-range-status" aria-labelledby="account-range-status-heading">
    <div className="personal-bests-heading"><h4 id="account-range-status-heading">Range receipt &amp; validation</h4><p>See what has reached us and what still needs checking.</p></div>
    {contributionSummary ? <>
      <div className="account-range-metrics" aria-label="Range validation status">
        <div><strong>{contributionSummary.validatedRanges.toLocaleString()}</strong><span>validated</span></div>
        <div><strong>{contributionSummary.awaitingValidationRanges.toLocaleString()}</strong><span>received · being checked</span></div>
        {contributionSummary.needsReviewRanges > 0 && <div><strong>{contributionSummary.needsReviewRanges.toLocaleString()}</strong><span>under review</span></div>}
        {contributionSummary.rejectedRanges > 0 && <div><strong>{contributionSummary.rejectedRanges.toLocaleString()}</strong><span>not accepted</span></div>}
      </div>
      {contributionSummary.campaigns.some(campaign => campaign.recentRanges.length) ? <ul className="account-range-list" aria-label="Recent candidate ranges">
        {contributionSummary.campaigns.flatMap(campaign => campaign.recentRanges.map((range, index) => ({ ...range, campaignId: campaign.campaignId, key: `${campaign.campaignId}:${range.prefix}:${index}` })))
          .slice(0, 10).map(range => <li key={range.key}><code>{range.prefix.toUpperCase()}</code><span>{range.status === "validated" ? "Validated" : range.status === "checking" ? "Received · validation in progress" : range.status === "needs-review" ? "Received · under review" : "Received · not accepted"}</span></li>)}
      </ul> : <p className="personal-bests-empty">No completed or pending candidate ranges are recorded yet. Once a result reaches the server, it will appear here.</p>}
    </> : <p className="personal-bests-empty" role="status">{contributionSummaryError || "Range validation details are temporarily unavailable. This does not affect work already received by the server."}</p>}
  </section>
  <div className="personal-bests"><div className="personal-bests-heading"><h4>Personal bests by program length</h4><p>Each row is your longest-output program found at that length.</p></div>
    {bestByProgramLength.length ? <div className="table-wrap"><table><caption className="visually-hidden">Your longest-output program for each program length and the candidate range where it was found</caption><thead><tr><th scope="col">Program length</th><th scope="col">Output length</th><th scope="col">Best program</th><th scope="col">Candidate range found</th></tr></thead><tbody>{bestByProgramLength.map(record => <tr key={record.programLength}><th scope="row">{record.programLength} nibbles</th><td className="total-cell">{record.outputLength?.toLocaleString() ?? "—"}</td><td className="program-cell"><code>{record.program ?? "—"}</code></td><td>{record.candidateRange ?? "—"}</td></tr>)}</tbody></table></div> : <p className="personal-bests-empty">No personal bests have been recorded yet. Completed candidate ranges will update this table.</p>}
  </div></div>{showSignOut && <form id="account-logout" action="/api/v1/account/logout" method="post" onSubmit={event => { event.preventDefault(); onSignOut(); }}><button className="button button-quiet" type="submit">Sign out</button></form>}</section>;
  if (state === "unavailable") return <section className="account-card"><div><p className="eyebrow">ACCOUNT REQUIRED</p><h3>Sign-in status unavailable</h3><p id="account-status" role="status">{error || "Account status is temporarily unavailable."} You need an account to participate.</p></div></section>;
  return <section className="account-card"><div><p className="eyebrow">ACCOUNT REQUIRED</p><h3>Create an account to participate</h3><p id="account-status" role="status">You need to sign in before your browser can reserve candidate ranges.</p><p>Your processed ranges and longest finds will be tracked on your account.</p></div>
    <div id="account-sign-in" className="provider-actions"><form action="/api/account/google/start" method="post"><button className="button button-light" type="submit">Continue with Google</button></form><form action="/api/account/github/start" method="post"><button className="button button-dark" type="submit">Continue with GitHub</button></form></div>
  </section>;
}

export function RunLaunchView({ campaignState = "loading", accountState = "guest", onStartRun = () => {} }) {
  const accountRequired = accountState !== "signed-in";
  return <section id="run-launch" className="solve-section" aria-labelledby="solve-heading">
    <div className="section-heading solve-heading"><div><p className="eyebrow">YOUR CONTRIBUTION</p><h2 id="solve-heading">Ready to run?</h2></div><Link className="text-link" to="/run-configuration">Review run configuration →</Link></div>
    {campaignState === "unavailable" && <p className="inline-error" role="alert">Campaign settings are unavailable. Please try again later.</p>}
    {campaignState === "empty" && <p className="empty-state">No campaigns are open right now.</p>}
    <div className="setup-card">
      <p className="run-launch-note">Your saved run type and device settings will be applied when you start.</p>
      <div className="setup-footer"><p><strong>{accountRequired ? "Sign in before starting." : "Nothing starts automatically."}</strong> {accountRequired ? "Create an account or sign in to reserve candidate ranges." : "Start runs a speed test first, shows the fastest evaluator and safe batch size, then waits for your confirmation."}</p><div className="setup-actions"><button id="solve-unit" type="button" onClick={onStartRun} className="button button-primary button-large" disabled={campaignState !== "ready" || accountRequired}>{accountRequired ? "Sign in to start" : "Start run"} <span aria-hidden="true">→</span></button></div></div>
    </div>
  </section>;
}

export function RunConfigurationView({ campaignState = "loading", accountState = "guest" }) {
  const [settings, setSettings] = React.useState(() => {
    const saved = readSavedRunConfiguration() ?? {};
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const deadline = new Date(Date.now() + 30 * 60_000);
    const localParts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(deadline);
    const parts = Object.fromEntries(localParts.filter(part => part.type !== "literal").map(part => [part.type, part.value]));
    const defaultMode = ["manual", "schedule", "duration", "count", "deadline"].includes(saved.mode) ? saved.mode : "manual";
    return { ...saved, mode: defaultMode,
      untilCondition: saved.untilCondition === "deadline" || defaultMode === "deadline" ? "deadline" : "count",
      count: saved.count ?? "100", allowance: saved.allowance ?? "268435456",
      durationValue: saved.durationValue ?? saved.durationMinutes ?? "10", durationUnit: saved.durationUnit ?? "minutes",
      requestedRanges: String(saved.requestedRanges ?? 5), sendResultsImmediately: saved.sendResultsImmediately === true,
      backend: saved.backend ?? "auto", cpuWorkers: saved.cpuWorkers ?? "auto", intensity: saved.intensity ?? "balanced",
      scheduleStart: saved.scheduleStart ?? "09:00", scheduleEnd: saved.scheduleEnd ?? "17:00",
      scheduleWeekdays: saved.scheduleWeekdays ?? ["mon", "tue", "wed", "thu", "fri"],
      scheduleTimeZone: saved.scheduleTimeZone ?? timeZone,
      deadlineDate: saved.deadlineDate ?? `${parts.year}-${parts.month}-${parts.day}`,
      deadlineTime: saved.deadlineTime ?? `${parts.hour}:${parts.minute}`,
      deadlineTimeZone: saved.deadlineTimeZone ?? timeZone,
      deadlineOffset: saved.deadlineOffset ?? "" };
  });
  React.useEffect(() => {
    saveRunConfiguration({ ...settings, durationMinutes: settings.durationUnit === "minutes" ? settings.durationValue : undefined,
      untilCondition: ["count", "deadline"].includes(settings.mode) ? settings.mode : settings.untilCondition,
      unitSize: "68719476736" });
  }, []);
  const { mode, untilCondition } = settings;
  const updateSettings = (key, value) => setSettings(previous => {
    const next = { ...previous, [key]: value };
    const stored = { ...next, durationMinutes: next.durationUnit === "minutes" ? next.durationValue : undefined,
      untilCondition: ["count", "deadline"].includes(next.mode) ? next.mode : next.untilCondition,
      unitSize: "68719476736" };
    saveRunConfiguration(stored);
    return next;
  });
  const updateMode = value => {
    const nextMode = value === "deadline" ? "deadline" : value;
    setSettings(previous => {
      const next = { ...previous, mode: nextMode,
        untilCondition: ["count", "deadline"].includes(nextMode) ? nextMode : previous.untilCondition };
      saveRunConfiguration({ ...next, durationMinutes: next.durationUnit === "minutes" ? next.durationValue : undefined,
        unitSize: "68719476736" });
      return next;
    });
  };
  const updateWeekday = (day, checked) => {
    const selected = new Set(settings.scheduleWeekdays);
    if (checked) selected.add(day); else selected.delete(day);
    updateSettings("scheduleWeekdays", ["mon", "tue", "wed", "thu", "fri", "sat", "sun"].filter(value => selected.has(value)));
  };
  return <div className="page-container route-page run-configuration-page">
    <header className="route-heading"><p className="eyebrow">YOUR CONTRIBUTION</p><h1>Run configuration</h1><p>Choose how your browser should contribute. Settings save on this device and are used when you start a run.</p></header>
    {campaignState === "unavailable" && <p className="inline-error" role="alert">Campaign settings are unavailable. Please try again later.</p>}
    {campaignState === "empty" && <p className="empty-state">No campaigns are open right now.</p>}
    <div className="setup-card">
      <div className="setup-grid">
        <div className="campaign-summary field-wide" aria-label="Campaign details"><span className="campaign-mark" aria-hidden="true">16</span><div><strong>Longest-program search</strong><p>One campaign · server-selected 7-nibble prefix · browser searches assigned ranges across the remaining 9 nibbles.</p><small>Each range may contain programs with different lengths. You do not choose a length.</small></div></div>
        <label className="field field-wide visually-hidden" id="solve-length-label" aria-hidden="true">Campaign<select id="solve-length" defaultValue=""><option value="">Loading campaign…</option></select><small id="solve-length-help">Campaign selected by server.</small></label>
        <fieldset className="run-mode-picker field-wide"><legend>Choose a run type</legend>
          <label className="run-mode-option"><input type="radio" name="run-type" value="manual" checked={mode === "manual"} onChange={event => updateMode(event.target.value)}/><span><strong>Just keep going</strong><small>Continue requesting ranges until you pause or stop.</small></span></label>
          <label className="run-mode-option"><input type="radio" name="run-type" value="schedule" checked={mode === "schedule"} onChange={event => updateMode(event.target.value)}/><span><strong>Scheduled</strong><small>Run only during the days and hours you choose.</small></span></label>
          <label className="run-mode-option"><input type="radio" name="run-type" value="duration" checked={mode === "duration"} onChange={event => updateMode(event.target.value)}/><span><strong>Run for</strong><small>Choose how long this run should stay active.</small></span></label>
          <label className="run-mode-option"><input type="radio" name="run-type" value="count" checked={mode === "count" || mode === "deadline"} onChange={() => updateMode("count")}/><span><strong>Run until</strong><small>Stop after a number of complete candidate ranges or at a date and time.</small></span></label>
          <select id="solve-mode" value={mode} onChange={event => updateMode(event.target.value)} aria-label="Run type" className="visually-hidden"><option value="manual">Just keep going</option><option value="schedule">Schedules</option><option value="count">Run until X candidate ranges</option><option value="duration">Run for X minutes</option><option value="deadline">Run until a date and time</option></select>
        </fieldset>
        <label className="field" id="solve-allowance-label" hidden>Maximum candidate ranges <input id="solve-allowance" type="text" inputMode="numeric" value={settings.allowance} onChange={event => updateSettings("allowance", event.target.value)}/></label>
        <fieldset className="field field-wide mode-fields duration-fields" id="solve-duration-label" hidden={mode !== "duration"}><legend>Run duration</legend>
          <div className="duration-control"><label className="field">Run for<input id="solve-duration" type="number" min="1" step="1" value={settings.durationValue} onChange={event => updateSettings("durationValue", event.target.value)}/></label><label className="field">Duration unit<select id="solve-duration-unit" value={settings.durationUnit} onChange={event => updateSettings("durationUnit", event.target.value)}><option value="minutes">Minutes</option><option value="hours">Hours</option><option value="days">Days</option><option value="weeks">Weeks</option></select></label></div>
          <small>The timer starts when you start the run and pauses when you pause it.</small>
        </fieldset>
        <fieldset className="field field-wide schedule-fields" id="solve-schedule-fields" hidden={mode !== "schedule"}><legend>Weekly schedule · <span id="schedule-time-zone-label">{settings.scheduleTimeZone}</span></legend>
          <div className="schedule-days">{[["mon","Monday"],["tue","Tuesday"],["wed","Wednesday"],["thu","Thursday"],["fri","Friday"],["sat","Saturday"],["sun","Sunday"]].map(([value,label])=><label key={value}><input type="checkbox" name="schedule-day" value={value} checked={settings.scheduleWeekdays.includes(value)} onChange={event => updateWeekday(value, event.target.checked)}/><span>{label}</span></label>)}</div>
          <div className="setup-grid schedule-time-grid"><label className="field">Start time<input id="solve-schedule-start" type="time" value={settings.scheduleStart} onChange={event => updateSettings("scheduleStart", event.target.value)}/></label><label className="field">End time<input id="solve-schedule-end" type="time" value={settings.scheduleEnd} onChange={event => updateSettings("scheduleEnd", event.target.value)}/></label></div>
          <small>Scheduled runs start and pause automatically while this page is open and visible. Your device’s local time zone is used.</small>
        </fieldset>
        <fieldset className="field field-wide mode-fields until-fields" id="solve-until-fields" hidden={!['count', 'deadline'].includes(mode)}><legend>Stop when</legend>
          <label className="field until-condition">Stop condition<select id="solve-until-condition" value={untilCondition} onChange={event => updateMode(event.target.value)}><option value="count">After a number of candidate ranges</option><option value="deadline">At a date and time</option></select></label>
          <label className="field" id="solve-count-label" hidden={mode !== "count" || untilCondition !== "count"}>Candidate ranges<input id="solve-count" type="number" min="1" max="65536" step="1" value={settings.count} onChange={event => updateSettings("count", event.target.value)}/><small>Stop after this many candidate ranges have been processed.</small></label>
          <div className="field field-wide" id="solve-deadline-fields" hidden={mode !== "deadline" || untilCondition !== "deadline"}><div className="setup-grid deadline-grid"><label className="field">Local date<input id="solve-deadline-date" type="date" value={settings.deadlineDate} onChange={event => updateSettings("deadlineDate", event.target.value)}/></label><label className="field">Local time<input id="solve-deadline-time" type="time" step="60" value={settings.deadlineTime} onChange={event => updateSettings("deadlineTime", event.target.value)}/></label><label className="field">IANA time zone<input id="solve-time-zone" type="text" autoComplete="off" value={settings.deadlineTimeZone} onChange={event => updateSettings("deadlineTimeZone", event.target.value)}/></label><label className="field" id="solve-offset-label" hidden>Repeated time offset<select id="solve-offset" value={settings.deadlineOffset} onChange={event => updateSettings("deadlineOffset", event.target.value)}><option value="">Choose an offset</option></select></label></div><pre id="solve-deadline-preview" className="deadline-preview" aria-live="polite">Choose a local date, time, and IANA zone.</pre></div>
        </fieldset>
        <label className="field">Compute method <select id="solve-backend" value={settings.backend} onChange={event => updateSettings("backend", event.target.value)}><option value="auto">Automatic</option><option value="gpu">WebGPU</option><option value="cpu">CPU (WASM)</option></select><small>Automatic tries WebGPU first, then uses your configured CPU worker count if WebGPU is unavailable. CPU remains available even when WebGPU works.</small></label>
        <label className="field">CPU workers <select id="solve-cpu-workers" value={settings.cpuWorkers} onChange={event => updateSettings("cpuWorkers", event.target.value)}><option value="auto">Auto · recommended</option>{Array.from({ length: 8 }, (_, index) => index + 1).map(count => <option key={count} value={count}>{count} {count === 1 ? "worker" : "workers"}</option>)}</select><small>Auto uses max(1, reported logical processors − 2), capped at 8. The speed test measures this configured count.</small></label>
        <label className="field">Intensity <select id="solve-intensity" value={settings.intensity} onChange={event => updateSettings("intensity", event.target.value)}><option value="low">Low</option><option value="balanced">Balanced</option><option value="high">High</option></select></label>
          <label className="field">Maximum ranges requested per lease<input id="solve-requested-ranges" type="number" min="1" max="5" step="1" value={settings.requestedRanges} onChange={event => updateSettings("requestedRanges", event.target.value)}/><small>A saved speed test chooses up to five sequential ranges that fit the remaining run limits. If the full batch is estimated to finish within 30 minutes, the browser uploads all results together; otherwise it uploads each completed range promptly.</small></label>
          <label className="field field-wide run-mode-option"><input id="solve-immediate-results" type="checkbox" checked={settings.sendResultsImmediately} onChange={event => updateSettings("sendResultsImmediately", event.target.checked)}/><span><strong>Send results immediately</strong><small>For testing, upload each completed range as soon as it finishes. Results still use the batch API, with one result in each request.</small></span></label>
        <input id="solve-unit-size" type="hidden" value="68719476736" readOnly/>
      </div>
      <div className="setup-footer"><p><strong>{accountState !== "signed-in" ? "Sign in before starting." : "Changes save automatically."}</strong> {accountState !== "signed-in" ? "Create an account or sign in to reserve candidate ranges." : "Return to the campaign and start when you are ready."}</p><Link className="button button-primary button-large" to="/">Back to campaign</Link></div>
    </div>
  </div>;
}

export function RunPreflightView({ state = "idle", progress, histories = {}, plan, error, reusedSavedSpeedTest = false, onContinue = () => {}, onCancel = () => {} }) {
  if (state === "idle") return null;
  const rate = plan?.fastest?.rate;
  const durationHours = plan?.estimatedBatchTimeMs === null || plan?.estimatedBatchTimeMs === undefined
    ? null : plan.estimatedBatchTimeMs / 3_600_000;
  return <div style={{ position: "fixed", inset: 0, zIndex: 100, display: "grid", placeItems: "center", padding: 20,
    background: "rgba(2, 13, 16, .82)" }}>
    <section role="dialog" aria-modal="true" aria-labelledby="run-preflight-title" className="setup-card"
      style={{ width: "min(100%, 620px)", boxShadow: "0 24px 90px rgba(0,0,0,.55)" }}>
      <p className="eyebrow">BEFORE YOUR RUN</p>
      <h2 id="run-preflight-title" style={{ marginTop: 0 }}>{state === "testing" ? "Checking your device speed" : state === "ready" && !(plan?.batchSize > 0) ? "This run can’t start" : "Your run is ready"}</h2>
      {state === "error" && <p role="alert">{error || "The run check failed. Review your settings and try again."}</p>}
      {state === "testing" ? <>
        <p>We measure WebGPU first, then compare the available WASM CPU paths. A CPU path below half of WebGPU’s measured rate stops after 10 seconds; otherwise it runs for up to 30 seconds. The fastest measured option determines the sequential batch size.</p>
        <p role="status" aria-live="polite">{progress?.backend ? `Testing ${progress.backend.replace("-", " ")}…` : "Preparing the speed test…"} {progress?.rate ? `Current rate: ${progress.rate.toLocaleString()} candidates/second.` : ""}</p>
        <div className="speed-test-results speed-test-live-charts preflight-speed-test-live-charts" aria-label="Live throughput graphs">
          {histories.webgpu?.length > 0 && <div className="speed-test-backend"><span>WebGPU · {progress?.backend === "webgpu" ? "in progress" : "finished"}</span><SpeedRateChart title="WebGPU throughput" history={histories.webgpu}/></div>}
          {histories.cpu?.length > 0 && <div className="speed-test-backend"><span>WASM CPU · 1 worker · {progress?.backend === "cpu" ? "in progress" : "finished"}</span><SpeedRateChart title="Single-worker WASM throughput" history={histories.cpu}/></div>}
          {histories["cpu-multicore"]?.length > 0 && <div className="speed-test-backend"><span>WASM CPU · {progress?.workerCount ?? "configured"} workers · {progress?.backend === "cpu-multicore" ? "in progress" : "finished"}</span><SpeedRateChart title="Multicore WASM throughput" history={histories["cpu-multicore"]}/></div>}
        </div>
      </> : plan?.batchSize > 0 ? <>
        <p>The fastest measured evaluator is <strong>{plan.fastest.label}</strong> at <strong>{rate.toLocaleString()} candidates/second</strong>.</p>
        <p>This run will request <strong>{plan.batchSize} candidate range{plan.batchSize === 1 ? "" : "s"} at a time</strong> and process them sequentially. The estimated processing time is {plan.estimatedBatchTimeMs < 60 * 60 * 1000 ? `${Math.max(1, Math.round(plan.estimatedBatchTimeMs / 60_000))} minutes` : `${durationHours.toFixed(1)} hours`}.</p>
        <p>{plan.batchUploadEligible
          ? "The whole allocation fits within the 30-minute window, so the browser will save the completed results and send them together in one request."
          : "This allocation is estimated to exceed 30 minutes, so the browser will upload each completed range promptly."} The plan also respects your remaining run allowance and time, the five-result request limit, and the lease safety window.</p>
        {reusedSavedSpeedTest && <p role="status">Using the speed test saved on this device. Run the speed test again from Device Performance to refresh it.</p>}
      </> : <>
        <p role="alert">{rate ? `At ${rate.toLocaleString()} candidates/second, one candidate range would take this device about ${formatFullRangeEstimate(rate).replace("~", "")}. ` : ""}This device cannot finish one full candidate range within the available time and lease safety limits. A browser with WebGPU is usually much faster.</p>
      </>}
      <div className="setup-footer">
        <p>{state === "testing" ? "No run or candidate range is requested until this check is complete." : "You can review this estimate before the run starts."}</p>
        <div className="setup-actions">
          <button className="button button-light" onClick={onCancel}>Cancel</button>
          {state === "ready" && <button className="button button-primary" onClick={onContinue} disabled={plan?.batchSize < 1}>Continue</button>}
        </div>
      </div>
    </section>
  </div>;
}

function candidateCount(value) {
  try { return BigInt(value ?? "0").toLocaleString(); } catch { return "0"; }
}

function estimatedDuration(seconds) {
  const minutes = Math.max(1, Math.round(seconds / 60));
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return hours ? `${hours} hr${hours === 1 ? "" : "s"}${remainder ? ` ${remainder} min` : ""}` : `${minutes} min`;
}

function formatElapsedTime(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor(total % 86_400 / 3_600);
  const minutes = Math.floor(total % 3_600 / 60);
  const remainder = total % 60;
  const clock = [hours, minutes, remainder].map(value => String(value).padStart(2, "0")).join(":");
  return days ? `${days}d ${clock}` : clock;
}

function LiveRangeProgress({ state, progress }) {
  const [clockNow, setClockNow] = React.useState(Date.now());
  React.useEffect(() => {
    if (state !== "running" || !progress?.startedAt) return undefined;
    const timer = setInterval(() => setClockNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [state, progress?.startedAt]);
  const history = progress?.history ?? [];
  const completed = BigInt(progress?.completed ?? "0");
  const total = BigInt(progress?.total ?? "0");
  const percentage = total > 0n ? Math.min(100, Number(completed * 10_000n / total) / 100) : 0;
  const latest = history.at(-1);
  const recent = history.filter(sample => latest && latest.updatedAt >= sample.updatedAt && latest.updatedAt - sample.updatedAt <= 30_000);
  const first = recent[0];
  const elapsedSeconds = first && latest ? (latest.updatedAt - first.updatedAt) / 1000 : 0;
  const delta = first && latest ? BigInt(latest.completed) - BigInt(first.completed) : 0n;
  const recentCandidatesPerSecond = elapsedSeconds >= 2 && delta > 0n ? Number(delta) / elapsedSeconds : 0;
  const candidatesPerSecond = recentCandidatesPerSecond > 0
    ? recentCandidatesPerSecond
    : progress?.elapsedSeconds >= 2 && Number.isFinite(progress?.rate) && progress.rate > 0 ? progress.rate : 0;
  const canEstimate = candidatesPerSecond > 0 && total > completed && state === "running";
  const remainingSeconds = canEstimate ? Number(total - completed) / candidatesPerSecond : 0;
  const expectedAt = canEstimate ? new Date((latest?.updatedAt ?? clockNow) + remainingSeconds * 1000).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }) : "—";
  const startedAt = Number.isFinite(progress?.startedAt) ? new Date(progress.startedAt).toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }) : "—";
  const elapsedEndAt = ["running", "paused"].includes(state)
    ? clockNow : latest?.updatedAt ?? progress?.updatedAt ?? progress?.startedAt ?? clockNow;
  const elapsedTime = Number.isFinite(progress?.startedAt)
    ? formatElapsedTime((elapsedEndAt - progress.startedAt) / 1000) : "—";
  const points = recent.length > 1 ? recent : history.slice(-2);
  const maxValue = Math.max(Number(completed), 1);
  const path = points.map((point, index) => {
    const x = points.length === 1 ? 550 : 30 + 520 * index / (points.length - 1);
    const y = 128 - Number(BigInt(point.completed)) / maxValue * 105;
    return `${index ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`;
  }).join(" ");
  const lastY = latest ? 128 - Number(BigInt(latest.completed)) / maxValue * 105 : 128;
  const waiting = total === 0n || (completed === 0n && progress?.phase === "received");
  const label = state === "paused" ? "Paused" : state === "uploading" ? "Sending result" : state === "scheduled" ? "Scheduled" : waiting ? "Work received" : completed >= total ? "Range complete" : "Searching";
  const activity = progress?.heartbeat && progress.phase === "wasm-fallback"
    ? "The GPU needs exact CPU checks for some candidates. Your browser is still working through this range."
    : progress?.heartbeat && progress.phase === "webgpu-batch"
      ? "WebGPU is working through the current batch. Your browser will report the checked candidates when they are ready."
      : "This range covers the nine-nibble suffix for one campaign prefix.";
  const prefix = /^[0-9a-f]{7}$/i.test(progress?.prefix ?? "") ? progress.prefix.toUpperCase() : null;
  const allocatedRanges = Number.isSafeInteger(progress?.allocatedRanges) ? progress.allocatedRanges : null;
  const rangesRemaining = Number.isSafeInteger(progress?.rangesRemaining) ? progress.rangesRemaining : null;
  const computeMethod = progress?.phase === "received" && state !== "paused" ? "Starting evaluator…"
    : progress?.backend === "auto" ? state === "paused" ? "Automatic · WebGPU, then WASM" : "Selecting evaluator…"
      : progress?.backend === "webgpu" && progress?.phase === "wasm-fallback" ? "WebGPU · exact WASM fallback"
      : progress?.backend === "webgpu" ? "WebGPU"
        : progress?.backend === "cpu-multicore" ? `WASM · ${progress.workerCount ?? "multiple"} ${progress.workerCount === 1 ? "core" : "cores"}`
          : progress?.backend === "cpu" ? `WASM · ${progress.workerCount ?? 1} ${progress.workerCount === 1 || progress.workerCount === undefined ? "core" : "cores"}`
            : "Waiting for evaluator";
  return <section className="live-progress-card" aria-label="Current candidate range progress">
    <div className="live-progress-top"><div><p className="eyebrow">CURRENT CANDIDATE RANGE</p><h3>{waiting ? "Your browser received work" : "Your browser is searching"}</h3><p>{waiting ? "Waiting for the first progress update from your browser." : activity}</p></div><span className={`live-progress-badge ${state === "paused" ? "paused" : state === "uploading" ? "sending" : waiting ? "waiting" : ""}`}><i/>{label}</span></div>
    <div className="live-range-identity" aria-label={prefix ? `Current seven-nibble prefix ${prefix}` : "Waiting for the candidate range prefix"}>
      <div className="live-prefix-block"><span className="eyebrow">SEVEN-NIBBLE RANGE PREFIX</span><code>{prefix ?? "Waiting…"}</code><small>The remaining nine nibbles are being searched by your browser.</small><span className="live-compute-method"><i/>Using {computeMethod}</span></div>
      <div className="live-allocation-block" aria-label="Candidate range allocation">
        <div><strong>{allocatedRanges === null ? "—" : allocatedRanges.toLocaleString()}</strong><span>ranges allocated</span></div>
        <div><strong>{rangesRemaining === null ? "—" : rangesRemaining.toLocaleString()}</strong><span>left to do</span></div>
      </div>
    </div>
    <div className="live-range-count"><strong>{percentage.toFixed(1)}%</strong><span>{waiting ? "Waiting for range details" : `${candidateCount(completed)} of ${candidateCount(total)} candidates checked`}</span></div>
    <div className="live-range-meter" role="progressbar" aria-label="Candidate range progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow={percentage}><i style={{ width: `${percentage}%` }}/></div>
    <div className="live-estimate-grid"><div className="live-estimate"><span className="eyebrow">ESTIMATED RANGE COMPLETION</span><strong>{expectedAt}</strong><small>{canEstimate ? `Your local time · about ${estimatedDuration(remainingSeconds)} left · updates as new progress arrives` : state === "paused" ? "Resume to refresh the estimate" : state === "uploading" ? "Range complete · waiting for the server receipt" : "Estimate appears after enough progress reports"}</small><div className="live-estimate-meta"><span><small>Started at</small><strong>{startedAt}</strong></span><span><small>Elapsed</small><strong>{elapsedTime}</strong></span></div></div><div className="live-rate"><span className="eyebrow">RECENT SEARCH SPEED</span><strong>{candidatesPerSecond > 0 ? `${Math.round(candidatesPerSecond).toLocaleString()} candidates/s` : "Measuring…"}</strong><small>{candidatesPerSecond > 0 ? "Calculated from recent browser updates" : "Waiting for consecutive progress updates"}</small></div></div>
    <div className="live-graph-heading"><div><h4>Progress over time</h4><p>Candidate checks reported by your browser</p></div><span>{latest ? `Updated ${Math.max(0, Math.round((Date.now() - latest.updatedAt) / 1000))} sec ago` : "No progress update yet"}</span></div>
    <div className="live-progress-graph" role="img" aria-label="Candidate progress over time"><svg viewBox="0 0 580 145" preserveAspectRatio="none"><path className="graph-grid" d="M30 23H565M30 58H565M30 93H565M30 128H565"/><path className="graph-line" d={path || "M30 128"}/>{latest && <circle className="graph-point" cx="550" cy={lastY} r="4"/>}</svg>{history.length < 2 && <span className="graph-empty">{waiting ? "Waiting for the first progress report." : "Collecting progress updates to draw the graph…"}</span>}</div>
    <div className="live-graph-axis"><span>{history.length > 1 ? "Earlier update" : "Range start"}</span><span>Now</span></div>
    <div className="live-progress-foot"><span>Estimate uses the recent search speed. It may move as your device’s speed changes.</span><span>Last browser update: {latest ? new Date(latest.updatedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" }) : "Not received"}</span></div>
  </section>;
}

export function RunDashboardView({ state = "idle", message = "Automatic tries WebGPU first, then falls back to the configured WASM CPU workers.", technicalMessage = message, backendMessage = message, uploadMessage = "No pending candidate-range upload.", progress = null, canPause = false, canResume = false, canStop = false, canSwitchToCpu = false, onPause = () => {}, onResume = () => {}, onStop = () => {}, onSwitchToCpu = () => {} }) {
  const live = ["starting", "waiting", "running", "active", "paused", "stopping", "failed", "uploading", "scheduled"].includes(state);
  return <section id="run-dashboard" className="run-section" aria-labelledby="run-heading">
    <div className="section-heading"><div><p className="eyebrow">LIVE RUN</p><h2 id="run-heading">Your browser’s contribution</h2></div><span className="run-indicator"><i/> {state === "idle" ? "Ready" : state === "uploading" ? "Submitting result" : state[0].toUpperCase() + state.slice(1)}</span></div>
    <div className="run-card">
      <div className="run-controls"><button id="pause-solve" type="button" className="button button-light" disabled={!canPause} onClick={onPause}>Pause</button><button id="resume-solve" type="button" className="button button-light" disabled={!canResume} onClick={onResume}>Resume</button><button id="stop-solve" type="button" className="button button-stop" disabled={!canStop} onClick={onStop}>Stop</button><button id="solve-switch-cpu" type="button" className="button button-light" hidden={!canSwitchToCpu} onClick={onSwitchToCpu}>Switch to CPU</button></div>
      <p id="run-status-message" className="run-message" aria-live="polite">{message}</p>
      <p id="solve-backend-status" className="run-message" aria-live="polite">{backendMessage}</p>
      {(state === "starting" || state === "waiting" || state === "running" || state === "active" || state === "paused" || state === "stopping" || state === "failed" || state === "uploading") && <LiveRangeProgress state={state} progress={progress}/>}
      <p id="solve-upload-status" className="run-message run-message-muted" aria-live="polite">{uploadMessage}</p>
      <details className="run-technical-details"><summary>Technical details</summary><pre id="solve-output" className="run-output" aria-live="polite">{state === "idle" ? "Ready. Review your saved run configuration, then start." : technicalMessage}</pre></details>
    </div>
  </section>;
}

export function LeaderboardView({ state = "loading", rows = [], refreshedAt = null,
  currentWinners = { state: "loading", lengths: [] }, onRetry = () => {}, onRetryCurrentWinners = () => {} }) {
  return <section id="leaderboard" className="leaderboard-section" aria-labelledby="credits-heading"><div id="credits-section">
    <div className="section-heading leaderboard-heading"><div><p className="eyebrow">COMMUNITY</p><h2 id="credits-heading">Volunteer leaderboard</h2></div><span className="leaderboard-note">Select a contributor to see their profile</span></div>
    <CurrentWinnersView {...currentWinners} onRetry={onRetryCurrentWinners} />
    <p className="section-intro">All accepted contributions and winning results are shown. When someone has not chosen a public alias, they appear as “No alias selected” and are marked uncredited.</p>
    <p id="credits-status" className="table-state" role="status" aria-live="polite">{state === "loading" ? "Loading the latest snapshot…" : state === "not-ready" ? "No public contribution snapshot is available yet." : state === "empty" ? "No public contributors are listed yet." : state === "error" ? "Leaderboard is temporarily unavailable." : "Current public contribution snapshot."}</p>
    {state === "error" && <div className="table-error"><button className="button button-quiet" onClick={onRetry}>Try again</button></div>}
    {state === "ready" && <><div className="table-wrap"><table id="credits-table"><thead><tr><th scope="col">Rank</th><th scope="col">Contributor</th><th scope="col">Candidate ranges</th><th scope="col">Longest found</th><th scope="col">Credits</th><th scope="col">30 days</th></tr></thead><tbody id="credits-rows">{rows.map(row => <tr key={`${row.rank}-${row.robohashId}`}><td className="rank-cell">{row.rank}</td><td className="alias-cell"><Link className="leaderboard-contributor contributor-profile-link" to={contributorProfilePath(row.robohashId)} aria-label={`View profile for ${row.aliasSelected ? row.alias : "unnamed contributor"}`}><MeshvatarAvatar seed={row.robohashId} className="robohash-avatar"/><span>{row.alias}</span>{!row.aliasSelected && <small className="uncredited-label">uncredited</small>}</Link></td><td>{row.processedRanges?.toLocaleString() ?? "—"}</td><td>{row.maxProgramLength === null || row.maxProgramLength === undefined ? "—" : `${row.maxProgramLength} nibbles`}</td><td className="total-cell">{row.lifetime?.total}</td><td>{row.last30Days?.total}</td></tr>)}</tbody></table></div>{rows.some(row => row.processedRanges === undefined || row.maxProgramLength === undefined) && <p className="snapshot-time">Range totals and longest finds are not yet available for every contributor.</p>}{refreshedAt && <p className="snapshot-time">Snapshot refreshed {new Date(refreshedAt).toLocaleString()}</p>}</>}
  </div></section>;
}

export function CurrentWinnersView({ state = "loading", lengths = [], readAt = null, onRetry = () => {} }) {
  const winnerCount = lengths.reduce((total, group) => total + Math.max(group.tiedPrograms ?? 0, group.winners.length), 0);
  return <section className="current-winners" aria-labelledby="current-winners-heading">
    <div className="current-winners-heading">
      <div><p className="eyebrow">THE BEST FOUND SO FAR</p><h3 id="current-winners-heading">Current best programs</h3><p>Every tied winner, grouped by program length.</p></div>
      {state === "ready" && <span className="current-winners-count">{lengths.length} lengths · {winnerCount} winning programs</span>}
    </div>
    {state === "loading" && <p className="current-winners-empty" role="status">Loading current winning programs…</p>}
    {state === "not-ready" && <p className="current-winners-empty">Current winning programs are not available yet.</p>}
    {state === "error" && <div className="current-winners-empty current-winners-error" role="alert"><span>Current winning programs could not be loaded.</span><button className="button button-quiet" onClick={onRetry}>Try again</button></div>}
    {state === "empty" && <p className="current-winners-empty">No winning programs have been recorded yet.</p>}
    {state === "ready" && <><div className="winner-length-list">
      {lengths.map(({ programLength, winners, tiedPrograms = winners.length }) => <section className="winner-length-card" key={programLength} aria-labelledby={`winner-length-${programLength}`}>
        <div className="winner-length-heading"><div className="winner-length-summary"><h4 id={`winner-length-${programLength}`}>{programLength}<span>nibbles</span></h4><span className="winner-output-score">Maximum output <strong>{Number(winners[0]?.outputLength ?? 0).toLocaleString()}</strong> characters</span></div><span>{winners.length === 1 ? "1 winner" : `${winners.length} tied winners`}</span></div>
        <ul className="winner-program-list">{winners.map(winner => {
          const contributorNames = winner.contributors.map(contributor => contributor.alias).join(", ");
          const candidateRange = `${winner.candidateRange.startId}–${winner.candidateRange.endId}`;
          const params = new URLSearchParams({ program: winner.program, outputScore: winner.outputLength,
            candidateId: winner.candidateId, candidateRange, semanticsRevision: winner.semanticsRevision,
            label: "Current leaderboard winner", ...(contributorNames ? { contributors: contributorNames } : {}) });
          return <li className="winner-program" key={`${winner.semanticsRevision}-${winner.candidateId}`}>
            <Link className="winner-program-link" to={`/emulator?${params}`} aria-label={`Run program ${winner.program} in the emulator`}>
              <span className="winner-program-details"><code aria-label={`Full ${programLength}-nibble program`}>{winner.program}</code></span>
              <span className="winner-run-label">Run in emulator <span aria-hidden="true">↗</span></span>
            </Link>
            <div className="winner-contributors">{winner.contributors.length ? winner.contributors.map(contributor => <Link className="winner-contributor contributor-profile-link" key={contributor.robohashId} to={contributorProfilePath(contributor.robohashId)} aria-label={`View profile for ${contributor.aliasSelected ? contributor.alias : "unnamed contributor"}`}>
              <MeshvatarAvatar seed={contributor.robohashId} className="robohash-avatar"/><span>{contributor.alias}</span>{!contributor.aliasSelected && <small className="uncredited-label">uncredited</small>}
            </Link>) : <span className="winner-no-contributor">No public contributor recorded</span>}</div>
          </li>;
        })}</ul>
        {tiedPrograms > winners.length && <p className="winner-more-ties">and {(tiedPrograms - winners.length).toLocaleString()} more tied {tiedPrograms - winners.length === 1 ? "program" : "programs"}, counted but not listed</p>}
      </section>)}
    </div>{readAt && <p className="snapshot-time">Winner standings read {new Date(readAt).toLocaleString()}</p>}</>}
  </section>;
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
  const workerRef = React.useRef(null);
  const [output, setOutput] = React.useState("Diagnostic ready.");
  const [running, setRunning] = React.useState(false);
  React.useEffect(() => () => workerRef.current?.terminate(), []);
  const cancel = () => {
    workerRef.current?.postMessage({ type: "cancel" });
    workerRef.current?.terminate();
    workerRef.current = null;
    setRunning(false);
    setOutput("Evaluation cancelled.");
  };
  const evaluate = () => {
    workerRef.current?.terminate();
    const worker = new Worker("/evaluator-worker.js", { type: "module" });
    workerRef.current = worker;
    setRunning(true);
    setOutput("Evaluating candidate…");
    worker.onmessage = ({ data }) => {
      if (data.type === "result") {
        const status = data.status ?? data.gpu?.status;
        setOutput(JSON.stringify({ outcome: status === 0 ? "halted" : status === 1 ? "cycled" : "unknown",
          backend: data.backend, steps: data.steps, outputCharacters: data.outputCharacters,
          ...(data.gpu?.reason ? { gpuUnavailableReason: data.gpu.reason } : {}) }, null, 2));
        worker.terminate();
        if (workerRef.current === worker) workerRef.current = null;
        setRunning(false);
      } else if (data.type === "error") {
        setOutput(data.message || "Evaluator failed.");
        worker.terminate();
        if (workerRef.current === worker) workerRef.current = null;
        setRunning(false);
      }
    };
    worker.onerror = event => {
      setOutput(event.message || "Evaluator worker failed to start.");
      worker.terminate();
      if (workerRef.current === worker) workerRef.current = null;
      setRunning(false);
    };
    worker.postMessage({ type: "evaluate", id: document.querySelector("#id").value.trim(),
      length: Number(document.querySelector("#length").value), backend: document.querySelector("#backend").value });
  };
  return <details className="diagnostic-lab"><summary>Evaluator diagnostics</summary>
    <section className="diagnostic-card"><h3>Evaluate one candidate</h3><p>Developer diagnostic. This does not reserve campaign work.</p><label className="field">Declared length (1–16)<input id="length" type="number" min="1" max="16" defaultValue="4"/></label><label className="field">Candidate ID<input id="id" inputMode="numeric" defaultValue="143"/></label><label className="field">Backend<select id="backend"><option value="auto">Automatic</option><option value="gpu">WebGPU, then CPU fallback</option><option value="cpu">WASM CPU</option></select></label><button id="start" className="button button-light" onClick={evaluate} disabled={running}>Evaluate candidate</button> <button id="cancel" className="button button-quiet" onClick={cancel} disabled={!running}>Cancel</button><pre id="output" className="run-output" aria-live="polite">{output}</pre></section>
    <section className="diagnostic-card"><h3>Full-space benchmark</h3><p>Developer-only exhaustive search. This can take a long time and use substantial device power.</p><label className="field">Program length<select id="search-length" defaultValue="6">{[1,2,3,4,5,6,7,8].map(length=><option key={length} value={length}>{length}</option>)}</select></label><label className="field">Backend<select id="search-backend"><option value="auto">Automatic</option><option value="webgpu">WebGPU</option><option value="cpu">WASM CPU</option></select></label><button id="search" className="button button-light">Search full space</button><pre id="search-output" className="run-output" aria-live="polite">Ready. Full-space search is a developer diagnostic.</pre></section>
  </details>;
}

export function CampaignPageView({ account = { state: "guest" }, campaignState = "ready", onConfigureRun, onStartRun }) {
  return <div className="page-container">
    <LandingView accountState={account.state} onGetStarted={onConfigureRun}/>
    <CapabilityNotice state="supported"/>
    <RunLaunchView campaignState={campaignState} accountState={account.state} onStartRun={onStartRun}/>
    <HowItWorksView/>
    <DiagnosticLabView/>
  </div>;
}

export function LiveRunPageView({ state = "idle", message, technicalMessage, backendMessage, uploadMessage, progress = null, canPause = false, canResume = false, canStop = false, canSwitchToCpu = false, onPause, onResume, onStop, onSwitchToCpu }) {
  const wakeLock = useWakeLockWhile(["starting", "waiting", "running", "active"].includes(state));
  const wakeLockCopy = {
    active: ["Keeping screen awake", "The browser will keep the screen awake while this page is visible and the run is active."],
    requesting: ["Turning screen on for this run…", "Requesting the browser’s screen wake lock."],
    hidden: ["Screen lock paused in background", "The browser releases the screen lock while this page is hidden and will request it again when you return."],
    unsupported: ["Screen may dim", "This browser does not support screen wake lock. Your run can continue while the page is open."],
    unavailable: ["Screen may dim", "The browser could not keep the screen awake. Your run can continue while the page is open."],
    inactive: ["Screen lock is off", state === "paused" ? "The run is paused; resume it to request the screen lock again." : "The screen lock is only requested while work is active."],
  }[wakeLock.status];
  const statusMessage = message ?? (state === "paused"
    ? "This run is paused. Resume it here when you want to continue."
    : state === "scheduled"
      ? "The schedule is active. This page will start work during its configured window."
      : state === "running" || state === "active"
        ? "Your browser received work. Progress and the completion estimate update as your browser reports results."
        : "Your search keeps running while you move between pages in this site.");
  return <div className="page-container route-page live-run-page">
    <header className="route-heading"><p className="eyebrow">YOUR CONTRIBUTION</p><h1>Live run</h1><p>Your search keeps running while you move between pages in this site. Use these controls to pause, resume, or stop it.</p></header>
    <div className={`live-run-wake-lock live-run-wake-lock-${wakeLock.status}`} role="status" aria-live="polite"><span className="live-run-wake-lock-dot" aria-hidden="true"/><strong>{wakeLockCopy[0]}</strong><span>{wakeLockCopy[1]}</span></div>
    <RunDashboardView state={state} message={message ?? statusMessage} technicalMessage={technicalMessage} backendMessage={backendMessage ?? message ?? statusMessage} uploadMessage={uploadMessage} progress={progress} canPause={canPause} canResume={canResume} canStop={canStop} canSwitchToCpu={canSwitchToCpu} onPause={onPause} onResume={onResume} onStop={onStop} onSwitchToCpu={onSwitchToCpu}/>
  </div>;
}

export function DevicePerformancePageView({ device = { state: "idle" }, speedTest, onDeviceCheck, onDeviceCancel, onSpeedTest, onSpeedTestCancel, unsupported = false }) {
  return <div className="page-container route-page device-performance-page">
    <header className="route-heading"><p className="eyebrow">DEVICE DIAGNOSTICS</p><h1>Device check &amp; speed test</h1><p>Check evaluator support and compare real search throughput on this device. These checks do not reserve campaign work.</p></header>
    {unsupported && <CapabilityNotice state="unsupported" error={device.error} diagnostic={device.diagnostic}/>}
    <DeviceCheckView {...device} speedTest={speedTest} onCheck={onDeviceCheck} onCancel={onDeviceCancel} onSpeedTest={onSpeedTest} onSpeedTestCancel={onSpeedTestCancel}/>
  </div>;
}

function AliasSettingsView({ account, onSaveAlias = async () => ({ ok: false, error: "Alias editing is unavailable." }) }) {
  const [draft, setDraft] = React.useState(account.alias ?? "");
  const [optedIn, setOptedIn] = React.useState(account.aliasSelected === true);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  React.useEffect(() => {
    setDraft(account.alias ?? "");
    setOptedIn(account.aliasSelected === true);
  }, [account.alias, account.aliasSelected]);
  const submit = async event => {
    event.preventDefault(); setSaving(true); setError(""); setNotice("");
    const alias = draft.trim();
    const result = await onSaveAlias(alias || null, !!alias && optedIn);
    setSaving(false);
    if (!result?.ok) setError(result?.error || "Could not save your alias. Please try again.");
    else setNotice("Alias settings saved.");
  };
  return <section className="account-card account-alias-settings" aria-labelledby="alias-settings-heading">
    <div className="alias-settings-copy"><p className="eyebrow">LEADERBOARD IDENTITY</p><h3 id="alias-settings-heading">Choose a public alias</h3>
      <p>Your avatar stays the same. Aliases are unique after trimming and case-insensitive Unicode normalization. Your profile is public whether or not you choose an alias.</p></div>
    <form className="alias-settings-form" onSubmit={submit}>
      <label className="field">Alias<input name="alias" type="text" autoComplete="nickname" maxLength={40} value={draft}
        onChange={event => setDraft(event.target.value)} placeholder="Choose an alias" aria-describedby="alias-settings-help"/></label>
      <p id="alias-settings-help" className="alias-settings-help">If another contributor already uses this alias, choose a different one.</p>
      <label className="alias-opt-in"><input type="checkbox" checked={optedIn} disabled={!draft.trim()}
        onChange={event => setOptedIn(event.target.checked)}/> Show this alias on the public leaderboard</label>
      {error && <p className="alias-settings-error" role="alert">{error}</p>}
      {notice && <p className="alias-settings-notice" role="status">{notice}</p>}
      <button className="button button-primary" type="submit" disabled={saving}>{saving ? "Saving…" : "Save alias"}</button>
    </form>
  </section>;
}

function NativeDeviceSettings() {
  const [state, setState] = React.useState({ status: "loading", devices: [], message: "" });
  const refresh = React.useCallback(async () => {
    setState(current => ({ ...current, status: "loading", message: "" }));
    try {
      const response = await fetch("/api/account/native-devices", { credentials: "same-origin", cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      if (!Array.isArray(body.devices) || body.devices.some(device => typeof device.deviceId !== "string" || typeof device.name !== "string")) throw new Error("Invalid device list");
      setState({ status: body.devices.length ? "ready" : "empty", devices: body.devices, message: "" });
    } catch { setState({ status: "error", devices: [], message: "Authorized devices could not be loaded." }); }
  }, []);
  React.useEffect(() => { void refresh(); }, [refresh]);
  const revoke = async device => {
    if (!window.confirm(`Revoke access for ${device.name}?`)) return;
    try {
      const response = await fetch(`/api/account/native-devices/${encodeURIComponent(device.deviceId)}/revoke`, { method: "POST", credentials: "same-origin" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setState(current => { const devices = current.devices.filter(item => item.deviceId !== device.deviceId); return { status: devices.length ? "ready" : "empty", devices, message: `${device.name} was revoked.` }; });
    } catch { setState(current => ({ ...current, message: `Could not revoke ${device.name}. Try again.` })); }
  };
  return <section className="account-card native-device-settings"><div><p className="eyebrow">NATIVE CLIENT ACCESS</p><h3>Authorized desktop and CLI devices</h3><p>These devices can request campaign work for your account. Revoke any device you no longer use.</p></div>
    {state.status === "loading" && <p role="status">Loading authorized devices…</p>}
    {state.status === "error" && <div><p role="alert">{state.message}</p><button className="button button-quiet" type="button" onClick={() => void refresh()}>Try again</button></div>}
    {state.status === "empty" && <p>No native devices are authorized.</p>}
    {state.devices.length > 0 && <ul className="native-device-list">{state.devices.map(device => <li key={device.deviceId}><div><strong>{device.name}</strong><span>Authorized {new Date(device.lastAuthorizedAt).toLocaleString()}</span></div><button className="button button-quiet" type="button" onClick={() => void revoke(device)}>Revoke</button></li>)}</ul>}
    {state.message && state.status !== "error" && <p role="status">{state.message}</p>}
  </section>;
}

export function AccountPageView({ account = { state: "guest" }, onSaveAlias, onSetProfilePrivate }) {
  return <div className="page-container route-page account-page">
    <header className="route-heading"><p className="eyebrow">YOUR CONTRIBUTION</p><h1>Account &amp; results</h1><p>Track processed candidate ranges and your longest-output program at each program length.</p></header>
    {account.state === "guest" ? <section className="account-card account-page-prompt"><div><p className="eyebrow">ACCOUNT REQUIRED</p><h2>Sign in to see your results</h2><p>Your processed ranges and personal bests are saved to your account.</p></div><Link className="button button-primary" to="/login">Sign in / create account</Link></section> :
      <div className="account-history-grid"><AccountView state={account.state} error={account.error} user={account.user} processedRanges={account.processedRanges ?? null} contributionSummary={account.contributionSummary ?? null} contributionSummaryError={account.contributionSummaryError ?? ""} bestByProgramLength={account.bestByProgramLength ?? []} showSignOut={false}/><HistoryView state="unavailable"/><AliasSettingsView account={account} onSaveAlias={onSaveAlias}/><ProfilePrivacySettingsView account={account} onSetProfilePrivate={onSetProfilePrivate}/><NativeDeviceSettings/></div>}
  </div>;
}

function DevelopmentQuickLogin() {
  const [email, setEmail] = React.useState("new-volunteer@example.test");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const [devLink, setDevLink] = React.useState("");
  const [copyStatus, setCopyStatus] = React.useState("");
  const users = [
    { name: "New Volunteer", email: "new-volunteer@example.test" },
    { name: "Returning Volunteer", email: "returning-volunteer@example.test" },
    { name: "Development Administrator", email: "admin@example.test" },
    { name: "Trusted Volunteer", email: "trusted-volunteer@example.test" },
  ];
  const getDevelopmentLink = async () => {
    setBusy(true); setError(""); setDevLink(""); setCopyStatus("");
    try {
      const response = await fetch("/api/v1/dev/magic-link", { method: "POST", credentials: "same-origin",
        headers: { Accept: "application/protobuf", "Content-Type": "application/protobuf" },
        body: new DevMagicLinkRequest().setEmail(email).serializeBinary() });
      if (!response.ok) {
        const result = response.headers.get("content-type")?.includes("application/protobuf")
          ? ApiError.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject() : {};
        throw new Error(result.message || "Could not create a development sign-in link.");
      }
      const result = DevMagicLinkResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
      setDevLink(result.url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create a development sign-in link.");
    } finally { setBusy(false); }
  };
  const copyDevelopmentLink = async () => {
    const copied = await copyTextToClipboard(devLink);
    setCopyStatus(copied
      ? "Link copied. Paste it into the browser or device where you want to sign in."
      : "Copy was blocked. Select the link below and copy it manually.");
  };
  const selectedUser = users.find(user => user.email === email);
  return <section className="account-card dev-quick-login-card">
    <div><p className="eyebrow">DEVELOPMENT ONLY</p><h2>Development quick login</h2>
      <p>Generate a one-time sign-in link for a seeded account. No email access is needed.</p>
      {error && <p className="inline-error" role="alert">{error}</p>}
    </div>
    <div className="dev-quick-login-controls">
      <label className="field">Test user<select value={email} onChange={event => { setEmail(event.target.value); setDevLink(""); setCopyStatus(""); }} disabled={busy}>
        {users.map(user => <option key={user.email} value={user.email}>{user.name} ({user.email})</option>)}
      </select></label>
      <button className="button button-primary" type="button" onClick={getDevelopmentLink} disabled={busy}>
        {busy ? "Creating link…" : "Get magic link"}
      </button>
    </div>
    {devLink && <div className="dev-login-ready" aria-label={`Development sign-in link for ${selectedUser?.name}`}>
      <div className="dev-login-ready-heading"><div><strong>Sign-in link ready</strong><span>One-time link for {selectedUser?.name}</span></div><span className="dev-login-one-time">SINGLE USE</span></div>
      <div className="dev-login-actions">
        <button className="button button-primary" type="button" onClick={() => window.location.assign(devLink)}>Open link and sign in</button>
        <button className="button button-quiet" type="button" onClick={copyDevelopmentLink}>Copy link</button>
      </div>
      <label className="field dev-login-url">Link to use elsewhere<input aria-label="Development sign-in link" type="text" readOnly value={devLink}
        onFocus={event => event.currentTarget.select()} onClick={event => event.currentTarget.select()}/></label>
      <p className="dev-login-copy-status" role="status" aria-live="polite">{copyStatus || "Open it here to sign in now, or copy it to use in another browser or device."}</p>
    </div>}
  </section>;
}

function EmailAccountForm() {
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  const [error, setError] = React.useState("");
  const submit = async event => {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "").trim();
    try {
      const response = await fetch("/api/auth/sign-in/magic-link", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, name: email.split("@")[0], callbackURL: `${window.location.origin}/` }) });
      const result = await parseJsonApiResponse(response, { url: "/api/auth/sign-in/magic-link", method: "POST", fallback: {} });
      if (!response.ok) throw new Error(result.message || result.error || "The request could not be completed.");
      setNotice("If this address can sign in, a sign-in link is on its way. Check your email.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "The request could not be completed.");
    }
    finally { setBusy(false); }
  };
  return <section className="account-card auth-card">
    <div><p className="eyebrow">EMAIL ACCOUNT</p><h2>Sign in with email</h2>
      <p>Sign in with a one-time link. New accounts are created when you open it.</p>
      {notice && <p className="auth-notice" role="status">{notice}</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}</div>
    <form className="auth-form" onSubmit={submit}>
      <label className="field">Email<input name="email" type="email" autoComplete="email" required/></label>
      <button className="button button-primary" type="submit" disabled={busy}>{busy ? "Please wait…" : "Email me a sign-in link"}</button>
    </form>
  </section>;
}

export function LoginPageView({ account = { state: "guest" } }) {
  return <div className="page-container route-page login-page">
    <header className="route-heading"><p className="eyebrow">JOIN THE SEARCH</p><h1>Sign in to participate</h1><p>An account is required to reserve candidate ranges and receive credit for your results.</p></header>
    {account.state === "signed-in" ? <section className="account-card account-page-prompt"><div><p className="eyebrow">ALREADY SIGNED IN</p><h2>Your account is ready</h2><p>View your processed ranges and personal bests.</p></div><Link className="button button-primary" to="/account">View account</Link></section> :
      <>{account.devMagicLinksEnabled && <DevelopmentQuickLogin/>}{account.emailAuthEnabled ? <EmailAccountForm/> : <p className="inline-status">Email account sign-in is not enabled in this runtime.</p>}<div className="legacy-provider-auth"><p className="eyebrow">EXISTING PROVIDER ACCOUNTS</p><p>Google and GitHub sign-in remain available for accounts created with those providers.</p><AccountView state={account.state} error={account.error}/></div></>}
  </div>;
}

export function LeaderboardPageView({ leaderboard = { state: "not-ready", rows: [] },
  currentWinners = { state: "loading", lengths: [] }, onRetry, onRetryCurrentWinners }) {
  return <div className="page-container route-page leaderboard-page">
    <h1 className="visually-hidden">Volunteer leaderboard</h1>
    <LeaderboardView {...leaderboard} currentWinners={currentWinners} onRetry={onRetry} onRetryCurrentWinners={onRetryCurrentWinners}/>
  </div>;
}

export function GeneralizationPageView() {
  const [mode, setMode] = React.useState("program");
  const [input, setInput] = React.useState("1 8 A E 4 1 F 0 0 0 0 0 0 0 0 0");
  const [length, setLength] = React.useState(16);
  const [status, setStatus] = React.useState("idle");
  const [error, setError] = React.useState("");
  const [analysis, setAnalysis] = React.useState(null);
  const [copyStatus, setCopyStatus] = React.useState("");
  const workerRef = React.useRef(null);
  const jobRef = React.useRef(0);
  const timeoutRef = React.useRef(null);

  const stopWorker = React.useCallback(() => {
    if (timeoutRef.current !== null) clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
    workerRef.current?.terminate();
    workerRef.current = null;
  }, []);
  React.useEffect(() => () => stopWorker(), [stopWorker]);

  const onAnalyze = event => {
    event.preventDefault();
    stopWorker();
    setError("");
    setCopyStatus("");
    setAnalysis(null);
    let parsed;
    try { parsed = parseGeneralizationInput({ mode, input, length }); }
    catch (problem) { setStatus("invalid"); setError(problem instanceof Error ? problem.message : "Check the program and length."); return; }
    setStatus("running");
    const jobId = ++jobRef.current;
    const worker = new Worker(new URL("./controllers/generalization.worker.js", import.meta.url), { type: "module" });
    workerRef.current = worker;
    timeoutRef.current = setTimeout(() => {
      if (workerRef.current !== worker) return;
      setStatus("unknown");
      setAnalysis(null);
      setError("Analysis exceeded the 20-second limit. No partial access trace or family was kept.");
      stopWorker();
    }, 20_000);
    worker.onerror = () => {
      if (workerRef.current !== worker) return;
      setStatus("error"); setAnalysis(null); setError("The canonical WASM evaluator could not complete this analysis."); stopWorker();
    };
    worker.onmessage = async ({ data }) => {
      if (data?.jobId !== jobId || workerRef.current !== worker) return;
      if (data.type === "error") {
        setStatus("error"); setAnalysis(null); setError(data.message || "The canonical evaluator could not complete this analysis."); stopWorker(); return;
      }
      if (data.type === "representative") {
        const result = data.representative;
        const generalized = buildGeneralization({ memory: parsed.memory, length, ...result });
        setAnalysis({ ...parsed, ...result, ...generalized, checkedVariants: [] });
        if (!generalized.variants.length) { setStatus("complete"); stopWorker(); return; }
        const variants = generalized.variants.map(variant => ({
          changedCell: variant.changedCell,
          id: encodeProgramId(variant.memory, length),
        }));
        worker.postMessage({ type: "spot-check", jobId, length, variants });
        return;
      }
      if (data.type === "spot-check") {
        setAnalysis(current => current ? { ...current, checkedVariants: data.checkedVariants ?? [] } : current);
        setStatus("complete"); stopWorker();
      }
    };
    worker.postMessage({ type: "generalize", jobId, length, id: parsed.id });
  };

  const cancel = () => {
    stopWorker();
    setStatus("cancelled");
    setAnalysis(null);
    setError("");
  };
  const copyPattern = async () => {
    if (!analysis) return;
    const copied = await copyTextToClipboard(patternText(analysis.cells));
    setCopyStatus(copied ? "Pattern copied." : "Copy was blocked. Select the pattern text to copy it.");
  };
  const labelFor = termination => ({ halted: "Halted", cycle: "Cycle detected", error: "Evaluator error", "step-limit": "Step limit reached" }[termination] ?? "Unknown");

  return <div className="page-container route-page generalization-page">
    <header className="route-heading"><p className="eyebrow">LOCAL PROGRAM ANALYSIS</p><h1>Generalize a program</h1><p>Run one candidate with the canonical evaluator, inspect its complete memory footprint, and see which cells could hold something else.</p></header>
    <form className="generalization-input-card" onSubmit={onAnalyze}>
      <fieldset className="generalization-mode">
        <legend>Input type</legend>
        <label><input type="radio" name="generalization-mode" value="program" checked={mode === "program"} onChange={() => setMode("program")}/> Program</label>
        <label><input type="radio" name="generalization-mode" value="id" checked={mode === "id"} onChange={() => setMode("id")}/> Candidate ID</label>
      </fieldset>
      <div className="generalization-form-row">
        <label className="field generalization-candidate">{mode === "program" ? "Program nibbles (hexadecimal)" : "Candidate ID (decimal)"}
          <input value={input} onChange={event => setInput(event.target.value)} autoComplete="off" spellCheck="false" aria-describedby="generalization-input-help"/>
        </label>
        <label className="field generalization-length">Declared length
          <select value={length} onChange={event => setLength(Number(event.target.value))}>{Array.from({ length: 16 }, (_, i) => i + 1).map(value => <option key={value} value={value}>{value} {value === 1 ? "nibble" : "nibbles"}</option>)}</select>
        </label>
        <button className="button button-primary" type="submit" disabled={status === "running"}>{status === "running" ? "Analyzing…" : "Run & generalize"}</button>
        {status === "running" && <button className="button button-quiet" type="button" onClick={cancel}>Cancel</button>}
      </div>
      <p id="generalization-input-help" className="generalization-help">Enter 0–F nibbles separated by spaces or commas. The example is the length-7 winner 1 8 A E 4 1 F, extended with zeroes to 16 cells to show an A–F score range and untouched * cells. Keep trailing zeroes by setting the declared length explicitly. Nothing is sent to the server.</p>
      {error && <p className="inline-error" role="alert">{error}</p>}
      {status === "cancelled" && <p className="inline-status" role="status">Analysis cancelled; no partial generalization was kept.</p>}
      {status === "running" && <p className="inline-status" role="status" aria-live="polite">Running the canonical C++ evaluator in a dedicated worker…</p>}
    </form>

    {analysis && <section className="generalization-results" aria-live="polite">
      <div className="generalization-result-heading"><div><p className="eyebrow">REPRESENTATIVE RESULT</p><h2 className="generalization-result-title">{labelFor(analysis.termination)}<GeneralizationInfo title={labelFor(analysis.termination)}>This is how the canonical evaluator finished this one input program. It does not describe the whole campaign.</GeneralizationInfo></h2></div><span className={`generalization-status ${analysis.termination}`}>{labelFor(analysis.termination)}</span></div>
      <div className="generalization-metrics">
        <div><div className="generalization-metric-title"><span>Candidate ID</span><GeneralizationInfo title="Candidate ID">The decimal number that encodes this program's nibble sequence at the declared length.</GeneralizationInfo></div><strong>{analysis.id}</strong></div>
        <div><div className="generalization-metric-title"><span>Declared length</span><GeneralizationInfo title="Declared length">How many leading nibbles belong to the program. Trailing zero nibbles count when included in this length.</GeneralizationInfo></div><strong>{analysis.length} nibbles</strong></div>
        <div><div className="generalization-metric-title"><span>Output score</span><GeneralizationInfo title="Output score">The number of characters emitted by this evaluation. A score-preserving range keeps this count, though the emitted text can differ.</GeneralizationInfo></div><strong>{BigInt(analysis.outputCharacters).toLocaleString()} chars</strong></div>
        <div><div className="generalization-metric-title"><span>Steps</span><GeneralizationInfo title="Steps">The number of instruction steps the evaluator executed before it halted, detected a cycle, or reached another stopping condition.</GeneralizationInfo></div><strong>{BigInt(analysis.steps).toLocaleString()}</strong></div>
        <div><div className="generalization-metric-title"><span>Full-range cells</span><GeneralizationInfo title="Full-range cells">Declared memory cells whose starting value is never read, because the program ignores them or overwrites them first. Each can vary freely from 0 through F, shown as * in the pattern.</GeneralizationInfo></div><strong>{analysis.wildcardCount}</strong></div>
        <div><div className="generalization-metric-title"><span>Score-preserving ranges</span><GeneralizationInfo title="Score-preserving ranges">Output-only cells that can vary within the displayed digit range while keeping the output character count the same. The output text may change.</GeneralizationInfo></div><strong>{analysis.rangeCount}</strong></div>
        <div><div className="generalization-metric-title"><span>Interchangeable operations</span><GeneralizationInfo title="Interchangeable operations">Instructions that only change a register the program never uses. Each can be swapped for any operation listed in its cell without changing the output.</GeneralizationInfo></div><strong>{analysis.operationCount}</strong></div>
        <div><div className="generalization-metric-title"><span>Represented candidates</span><GeneralizationInfo title="Represented candidates">The number of programs described by the generalized pattern: multiply the available choices in every variable cell. It is not a count of verified winners.</GeneralizationInfo></div><strong>{analysis.familySize === null ? "Unavailable" : BigInt(analysis.familySize).toLocaleString()}</strong></div>
      </div>
      <div className="generalization-layout">
        <section className="generalization-panel">
          <div className="generalization-panel-heading"><h3>16-cell memory access map<GeneralizationInfo title="16-cell memory access map">Each tile is one of the evaluator's 16 memory cells. The colors and border styles show whether its value is fixed, can vary within a score-preserving range, can be swapped for another operation, is never read and fully variable, or lies outside the declared length.</GeneralizationInfo></h3><span>From the full evaluator trace</span></div>
          <div className="generalization-memory" aria-label="Memory access map">
            {analysis.cells.map(cell => <div key={cell.index} className={`generalization-cell ${cell.kind} ${cell.accessed ? "accessed" : ""}`} aria-label={`Cell ${cell.index.toString(16).toUpperCase()}: ${cell.kind === "wildcard" ? "any nibble 0 through F" : cell.kind === "range" ? `score-preserving range ${cell.label}` : cell.kind === "operation" ? `interchangeable operations ${cell.label}` : cell.kind === "padding" ? "zero padding" : `fixed at ${cell.value.toString(16).toUpperCase()}`}${cell.accessed ? ", accessed" : ", untouched"}`}>
              <small>{cell.index.toString(16).toUpperCase().padStart(2, "0")}</small><strong>{cell.kind === "wildcard" ? "*" : cell.choices ? cell.label : cell.value.toString(16).toUpperCase()}</strong><span>{cell.kind === "wildcard" ? "0–F" : cell.kind === "range" ? "SCORE" : cell.kind === "operation" ? "SWAP" : cell.kind === "padding" ? "PAD" : cell.accessed ? "USED" : "FIXED"}</span>
            </div>)}
          </div>
          <div className="generalization-legend"><span><i className="fixed-key"/>Accessed cell · value fixed</span><span><i className="range-key"/>Output-only cell · same score-width range</span><span><i className="operation-key"/>Operation on an unused register · swappable</span><span><i className="wildcard-key"/>Starting value never read · * = full 0–F range</span><span><i className="padding-key"/>Outside declared length · fixed zero</span></div>
          <p className="generalization-access-summary">Accessed {analysis.cells.filter(cell => cell.index < analysis.length && cell.accessed).length} of {analysis.length} declared cells. Padding remains zero, even when the evaluator also reads it.</p>
        </section>
        <section className="generalization-panel generalization-pattern-panel">
          <div className="generalization-panel-heading"><h3>Generalized pattern<GeneralizationInfo title="Generalized pattern">Fixed cells keep their exact nibble. [0–9] or [A–F] marks an output-only cell with the same output width. Other bracketed sets, such as [1–7], list operations that can replace each other because their register is never used. * marks a declared cell whose starting value is never read, so it can be any nibble from 0 through F.</GeneralizationInfo></h3><button className="button button-quiet" type="button" onClick={copyPattern}>Copy pattern</button></div>
          <code className="generalization-pattern">{patternText(analysis.cells)}</code>
          <p className="generalization-family">{analysis.canGeneralize ? `${analysis.wildcardCount} wildcard cells · ${BigInt(analysis.familySize).toLocaleString()} represented candidates` : "No family claim: this execution did not produce a complete usable access trace."}</p>
          {copyStatus && <p className="inline-status" role="status">{copyStatus}</p>}
          <div className="generalization-spot-checks"><h4>Example spot checks</h4>{analysis.checkedVariants.length ? <ul>{analysis.checkedVariants.map((variant, index) => {
            const halted = analysis.termination === "halted";
            const same = variant.result.termination === analysis.termination && (!halted || variant.result.outputCharacters === analysis.outputCharacters);
            const cell = Array.isArray(variant.changedCell) ? variant.changedCell.map(value => value.toString(16).toUpperCase()).join(", ") : variant.changedCell.toString(16).toUpperCase();
            return <li key={`${cell}-${index}`}><span>Changed cell {cell}</span><strong>{same ? halted ? "Same termination and score" : "Same termination" : "Different result — examples only"}</strong></li>;
          })}</ul> : <p>No variable cells were available for sample variants.</p>}<small>Spot checks are examples. The evaluator's trace of which values the program uses supports the generalization claim.</small></div>
        </section>
      </div>
      <aside className="generalization-warning"><strong>Analysis only.</strong> Score-preserving output ranges may change the emitted text. This representative pattern does not prove campaign coverage or optimality and cannot prune server allocations. Results stay in this browser; no run, lease, receipt, or contribution record is created.</aside>
    </section>}
  </div>;
}


