import { decodeProgramId, parseExactDecimal } from "./candidate-range.js";

const output = document.querySelector("#output");
const start = document.querySelector("#start");
const cancel = document.querySelector("#cancel");
const search = document.querySelector("#search");
const searchOutput = document.querySelector("#search-output");
const cpuSearchOption = document.querySelector('#search-backend option[value="cpu"]');
const solveButton = document.querySelector("#solve-unit");
const pauseSolveButton = document.querySelector("#pause-solve");
const resumeSolveButton = document.querySelector("#resume-solve");
const stopSolveButton = document.querySelector("#stop-solve");
const newSolveRunButton = document.querySelector("#new-solve-run");
const solveOutput = document.querySelector("#solve-output");
const solveMode = document.querySelector("#solve-mode");
const solveCount = document.querySelector("#solve-count");
const solveUnitSize = document.querySelector("#solve-unit-size");
const solveRunStorageKey = "p18-demo-length-2-run-v2";
const solveGuestStorageKey = "p18-demo-length-2-guest-v1";
let worker;
let workerMode;
let solveWorker;
let solveRunning = false;
let solvePauseRequested = false;
let solveStopRequested = false;
let solveRunInfo;
let solveCompletedLocal = 0n;

function readSavedSolveRun() {
  try { return JSON.parse(localStorage.getItem(solveRunStorageKey) ?? "null"); }
  catch { return null; }
}

async function solveRequest(path, body, method = "POST") {
  const response = await fetch(path, {
    method, credentials: "same-origin", cache: "no-store",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const value = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(`Server returned ${response.status}: ${value?.error ?? "request failed"}`);
  return value;
}

async function ensureSolveGuest() {
  if (localStorage.getItem(solveGuestStorageKey) === "ready") return;
  await solveRequest("/api/guest-session", {});
  localStorage.setItem(solveGuestStorageKey, "ready");
}

function validPositiveInput(input, maximum, name) {
  const value = input.value.trim();
  if (!/^[0-9]+$/.test(value)) throw new RangeError(`${name} must be a positive whole number`);
  const parsed = BigInt(value);
  if (parsed < 1n || parsed > BigInt(maximum)) throw new RangeError(`${name} must be between 1 and ${maximum}`);
  return parsed;
}

function updateSolveMode() {
  document.querySelector("#solve-count-label").hidden = solveMode.value !== "count";
}
solveMode.addEventListener("change", updateSolveMode);
updateSolveMode();

function setSolveControls(state) {
  solveButton.disabled = solveRunning;
  pauseSolveButton.disabled = solvePauseRequested || solveStopRequested || !(solveRunning || state === "active");
  resumeSolveButton.disabled = solveRunning || state !== "paused";
  stopSolveButton.disabled = !solveRunning && !["created", "active", "paused"].includes(state);
  newSolveRunButton.disabled = solveRunning;
}

async function refreshSolveStatus() {
  if (!solveRunInfo) return null;
  const status = await solveRequest(`/api/runs/${encodeURIComponent(solveRunInfo.runId)}`, undefined, "GET");
  solveRunInfo.state = status.run.state;
  const receiptById = new Map((status.receipts ?? []).map(receipt => [receipt.submissionId, receipt]));
  const reported = (status.evidence ?? []).reduce((sum, item) => {
    const receipt = receiptById.get(item.submissionId);
    return item.intervalReported && receipt
      ? sum + BigInt(receipt.result.interval.endId) - BigInt(receipt.result.interval.startId) : sum;
  }, 0n);
  const received = BigInt(status.submittedCandidates ?? "0");
  const pendingValidation = (status.receipts ?? []).filter(receipt => receipt.validation === "pending").length;
  solveOutput.textContent = [
    `Run ${status.run.runId} — ${status.run.state}`,
    `Assigned: ${status.run.allocatedCandidates} / ${status.run.candidateAllowance} candidates`,
    `Completed locally: ${solveCompletedLocal}`, `Received: ${received} (${pendingValidation} pending validation)`, `Reported: ${reported}`,
    `Outstanding leases: ${status.outstandingCandidates}`,
    (status.receipts ?? []).length ? `Receipts: ${(status.receipts ?? []).length} (pending validation may remain)` : "Receipts: 0",
  ].join("\n");
  setSolveControls(status.run.state);
  return status;
}

async function loadSavedSolveRun({ quiet = false } = {}) {
  const saved = readSavedSolveRun();
  if (!saved?.runId) return null;
  try {
    const status = await solveRequest(`/api/runs/${encodeURIComponent(saved.runId)}`, undefined, "GET");
    solveRunInfo = saved;
    if (saved.mode) solveMode.value = saved.mode;
    if (saved.unitSize) solveUnitSize.value = saved.unitSize;
    if (saved.mode === "count" && saved.allowance) solveCount.value = saved.allowance;
    updateSolveMode();
    solveCompletedLocal = BigInt(saved.completedLocal ?? "0");
    await refreshSolveStatus();
    if (!quiet && status.run.state !== "completed") {
      solveOutput.textContent += "\nSaved run restored. No work starts on reload; choose Start / Continue or Resume to retry outstanding work.";
    }
    return status;
  } catch (error) {
    if (!quiet) solveOutput.textContent = `Saved run could not be restored: ${error.message}`;
    return null;
  }
}

async function createSolveRun() {
  await ensureSolveGuest();
  const mode = solveMode.value;
  const allowance = mode === "count" ? validPositiveInput(solveCount, 65_536, "Candidate count") : 65_536n;
  const unitSize = validPositiveInput(solveUnitSize, 100, "Unit size");
  const { run } = await solveRequest("/api/runs", {
    campaignId: "demo-length-2", candidateAllowance: allowance.toString(),
    stopCondition: { kind: mode },
  });
  solveRunInfo = { runId: run.runId, mode, allowance: allowance.toString(), unitSize: unitSize.toString(), completedLocal: "0" };
  solveMode.value = mode;
  solveUnitSize.value = unitSize.toString();
  if (mode === "count") solveCount.value = allowance.toString();
  updateSolveMode();
  localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
  solveCompletedLocal = 0n;
  await refreshSolveStatus();
  return run;
}

async function runSolveWorker(assignment) {
  solveWorker?.terminate();
  solveWorker = new Worker(new URL("./evaluator-worker.js", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    const current = solveWorker;
    current.onmessage = ({ data }) => {
      if (data.type === "solve-progress") {
        solveOutput.textContent = `Evaluating ${data.completed} / ${data.total} IDs in the current unit…\n${solveRunInfo.state}`;
      } else if (data.type === "solve-result") {
        solveWorker = undefined;
        current.terminate();
        resolve(data);
      } else if (data.type === "solve-cancelled") {
        solveWorker = undefined;
        current.terminate();
        resolve(null);
      } else if (data.type === "error") {
        solveWorker = undefined;
        current.terminate();
        reject(new Error(data.message));
      }
    };
    current.onerror = event => {
      solveWorker = undefined;
      current.terminate();
      reject(new Error(event.message));
    };
    current.postMessage({ type: "solve-unit", assignment });
  });
}

async function solveLoop() {
  if (solveRunning) return;
  solveRunning = true;
  solvePauseRequested = false;
  solveStopRequested = false;
  solveButton.textContent = "Working…";
  setSolveControls(solveRunInfo?.state ?? "created");
  try {
    let status = await refreshSolveStatus();
    if (!solveRunInfo) {
      await createSolveRun();
      status = await refreshSolveStatus();
    }
    if (status?.run.state === "paused") throw new Error("This run is paused. Choose Resume to continue it.");
    if (["stopped", "expired", "completed"].includes(status?.run.state)) throw new Error(`This run is ${status.run.state}. Choose New run to create another.`);
    if (solvePauseRequested && solveRunInfo) {
      await solveRequest(`/api/runs/${encodeURIComponent(solveRunInfo.runId)}/pause`, {});
    }

    const pending = solveRunInfo.pendingSubmission;
    if (pending) {
      solveOutput.textContent = "Retrying the saved complete unit submission…";
      await solveRequest(`/api/runs/${encodeURIComponent(solveRunInfo.runId)}/results`, pending);
      delete solveRunInfo.pendingSubmission;
      delete solveRunInfo.activeRequestId;
      delete solveRunInfo.activeAssignment;
      localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
      await refreshSolveStatus();
    }

    while (!solvePauseRequested && !solveStopRequested) {
      const requestId = solveRunInfo.activeRequestId ?? crypto.randomUUID();
      solveRunInfo.activeRequestId = requestId;
      localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
      const lease = await solveRequest(`/api/runs/${encodeURIComponent(solveRunInfo.runId)}/lease`, {
        requestId, requestedCandidates: solveRunInfo.unitSize,
      });
      if (solvePauseRequested || solveStopRequested) break;
      if (lease.status !== "leased") {
        if (lease.status === "waiting") {
          solveOutput.textContent = "Waiting for outstanding assigned work or a lease to expire…";
          await new Promise(resolve => setTimeout(resolve, 250));
          const latest = await refreshSolveStatus();
          if (latest?.outstandingCandidates === "0" && solveRunInfo.activeRequestId === requestId) {
            // The saved request was likely an expired lease after a reload; retry with a fresh stable key.
            delete solveRunInfo.activeRequestId;
            delete solveRunInfo.activeAssignment;
            localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
          }
          continue;
        }
        if (lease.status === "paused") break;
        if (lease.status === "exhausted") {
          await refreshSolveStatus();
          solveOutput.textContent += "\nAllowance exhausted; no more IDs will be assigned.";
          break;
        }
        throw new Error(`Run cannot lease work: ${lease.status}`);
      }
      const assignment = lease.assignment;
      solveRunInfo.activeAssignment = assignment;
      localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
      const from = BigInt(assignment.interval.startId);
      const to = BigInt(assignment.interval.endId);
      solveOutput.textContent = `Assigned ${to - from} IDs (${from}–${to - 1n}); evaluating…`;
      const evaluated = await runSolveWorker(assignment);
      if (!evaluated) {
        if (solveStopRequested || solvePauseRequested) break;
        throw new Error("Unit evaluation was interrupted. It remains assigned and can be retried after its lease expires.");
      }

      solveCompletedLocal += to - from;
      solveRunInfo.completedLocal = solveCompletedLocal.toString();
      const payload = {
        submissionId: crypto.randomUUID(), assignment,
        result: evaluated.result, contentHash: evaluated.contentHash,
      };
      solveRunInfo.pendingSubmission = payload;
      localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
      await solveRequest(`/api/runs/${encodeURIComponent(solveRunInfo.runId)}/results`, payload);
      delete solveRunInfo.pendingSubmission;
      delete solveRunInfo.activeRequestId;
      delete solveRunInfo.activeAssignment;
      localStorage.setItem(solveRunStorageKey, JSON.stringify(solveRunInfo));
      await refreshSolveStatus();
      if (solvePauseRequested || solveStopRequested) break;
    }
  } catch (error) {
    solveOutput.textContent = `Solve controller paused: ${error.message}`;
  } finally {
    solveWorker?.terminate(); solveWorker = undefined;
    solveRunning = false;
    solveButton.textContent = "Start / Continue";
    if (solveStopRequested && solveRunInfo) {
      try { await solveRequest(`/api/runs/${encodeURIComponent(solveRunInfo.runId)}/stop`, {}); }
      catch (error) { solveOutput.textContent += `\nStop request failed: ${error.message}`; }
    }
    const finalStatus = await refreshSolveStatus().catch(() => null);
    if (solvePauseRequested && finalStatus?.run.state === "paused") {
      solveOutput.textContent += solveRunInfo.activeRequestId && finalStatus.outstandingCandidates !== "0"
        ? "\nPaused. The incomplete lease is retained and Resume will re-evaluate that unit from its beginning."
        : "\nPaused. No additional units will be requested until Resume.";
    }
    if (solveStopRequested && finalStatus?.run.state === "stopped")
      solveOutput.textContent += "\nStopped. Any incomplete lease was returned; acknowledged receipts remain recorded.";
    solvePauseRequested = false;
    solveStopRequested = false;
    setSolveControls(solveRunInfo?.state ?? "created");
  }
}

solveButton.addEventListener("click", () => { void solveLoop(); });

pauseSolveButton.addEventListener("click", async () => {
  if (!solveRunInfo || solvePauseRequested) return;
  solvePauseRequested = true;
  pauseSolveButton.disabled = true;
  try {
    await solveRequest(`/api/runs/${encodeURIComponent(solveRunInfo.runId)}/pause`, {});
    if (solveWorker) solveWorker.postMessage({ type: "cancel" });
    if (!solveRunning) await refreshSolveStatus();
    else solveOutput.textContent = "Pausing at the next evaluator slice. The incomplete unit stays assigned for explicit retry…";
  } catch (error) { solveOutput.textContent = `Pause failed: ${error.message}`; }
});

resumeSolveButton.addEventListener("click", async () => {
  if (!solveRunInfo || solveRunning) return;
  try {
    await solveRequest(`/api/runs/${encodeURIComponent(solveRunInfo.runId)}/resume`, {});
    await solveLoop();
  } catch (error) { solveOutput.textContent = `Resume failed: ${error.message}`; }
});

stopSolveButton.addEventListener("click", () => {
  if (!solveRunInfo) return;
  solveStopRequested = true;
  stopSolveButton.disabled = true;
  if (solveWorker) {
    solveOutput.textContent = "Stopping at the next evaluator slice; the partial unit will not be submitted…";
    solveWorker.postMessage({ type: "cancel" });
  } else if (!solveRunning) {
    void solveRequest(`/api/runs/${encodeURIComponent(solveRunInfo.runId)}/stop`, {})
      .then(() => refreshSolveStatus())
      .catch(error => { solveOutput.textContent = `Stop failed: ${error.message}`; });
  }
});

newSolveRunButton.addEventListener("click", async () => {
  if (solveRunning) return;
  try {
    await ensureSolveGuest();
    await createSolveRun();
    solveOutput.textContent += "\nNew run created. No work starts until Start / Continue is clicked.";
  } catch (error) { solveOutput.textContent = `Could not create run: ${error.message}`; }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && solveRunning && !solvePauseRequested) {
    solvePauseRequested = true;
    pauseSolveButton.disabled = true;
    if (solveRunInfo) {
      void solveRequest(`/api/runs/${encodeURIComponent(solveRunInfo.runId)}/pause`, {})
        .then(() => {
          if (solveWorker) solveWorker.postMessage({ type: "cancel" });
          if (!solveRunning) return refreshSolveStatus();
        })
        .catch(error => { solveOutput.textContent = `Automatic hidden-tab pause failed: ${error.message}`; });
    }
  } else if (document.visibilityState === "visible" && solveRunInfo?.state === "paused") {
    void refreshSolveStatus().then(() => {
      solveOutput.textContent += "\nPage is visible. Choose Resume to continue; work does not restart automatically.";
    });
  }
});

void loadSavedSolveRun();

function updateSearchBackends() {
  const gpuRequired = Number(document.querySelector("#search-length").value) > 6;
  cpuSearchOption.disabled = gpuRequired;
  if (gpuRequired && document.querySelector("#search-backend").value === "cpu")
    document.querySelector("#search-backend").value = "auto";
}

document.querySelector("#search-length").addEventListener("change", updateSearchBackends);
updateSearchBackends();

start.addEventListener("click", () => {
  try {
    const length = Number(document.querySelector("#length").value);
    const id = parseExactDecimal(document.querySelector("#id").value, "candidate ID").toString();
    decodeProgramId(id, length);
    worker?.terminate();
    worker = new Worker(new URL("./evaluator-worker.js", import.meta.url), { type: "module" });
    workerMode = "evaluate";
    search.disabled = true;
    start.disabled = true;
    cancel.disabled = false;
    output.textContent = `Evaluating length ${length}, candidate ${id}…`;
    worker.onmessage = ({ data }) => {
      if (data.type === "progress") output.textContent = `CPU continuation: ${data.steps} instructions…`;
      if (data.type === "error") output.textContent = `Error: ${data.message}`;
      if (data.type === "result") {
        const meanings = ["halted", "cycled", "pending", "error"];
        output.textContent = JSON.stringify({
          outcome: meanings[data.status] ?? "unknown",
          backend: data.backend,
          steps: data.steps,
          outputCharacters: data.outputCharacters,
          gpu: data.gpu,
        }, null, 2);
      }
      if (data.type === "error" || data.type === "result") {
        worker.terminate(); worker = undefined; workerMode = undefined;
        start.disabled = false; search.disabled = false; cancel.disabled = true;
      }
    };
    worker.postMessage({ type: "evaluate", id, length, backend: document.querySelector("#backend").value,
      gpuBudget: 128, cpuBudget: 250000 });
  } catch (error) { output.textContent = error.message; }
});

search.addEventListener("click", () => {
  const length = Number(document.querySelector("#search-length").value);
  worker?.terminate();
  worker = new Worker(new URL("./evaluator-worker.js", import.meta.url), { type: "module" });
  workerMode = "search";
  start.disabled = true;
  search.disabled = true;
  cancel.disabled = false;
  const backend = document.querySelector("#search-backend").value;
  searchOutput.textContent = `Searching all length ${length} candidates with ${backend}…`;
  worker.onmessage = ({ data }) => {
    if (data.type === "search-progress") {
      searchOutput.textContent = `Searched ${data.processed.toLocaleString()} / ${data.total.toLocaleString()} candidate IDs (${data.rate.toLocaleString()} IDs/s)…`;
    }
    if (data.type === "search-result") {
      searchOutput.textContent = JSON.stringify(data.result, null, 2);
      worker.terminate(); worker = undefined; workerMode = undefined;
      start.disabled = false; search.disabled = false; cancel.disabled = true;
    }
    if (data.type === "error") {
      searchOutput.textContent = `Error: ${data.message}`;
      worker.terminate(); worker = undefined; workerMode = undefined;
      start.disabled = false; search.disabled = false; cancel.disabled = true;
    }
  };
  worker.postMessage({ type: "search", length, chunkSize: 8192, backend });
});

cancel.addEventListener("click", () => {
  worker?.postMessage({ type: "cancel" });
  worker?.terminate(); worker = undefined;
  if (workerMode === "search") searchOutput.textContent = "Search cancelled. Partial results were discarded.";
  else output.textContent = "Cancelled. The candidate was not completed.";
  workerMode = undefined;
  start.disabled = false; cancel.disabled = true;
  search.disabled = false;
});
