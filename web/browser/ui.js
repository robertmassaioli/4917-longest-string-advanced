import { decodeProgramId, parseExactDecimal } from "./candidate-range.js";

const output = document.querySelector("#output");
const start = document.querySelector("#start");
const cancel = document.querySelector("#cancel");
const search = document.querySelector("#search");
const searchOutput = document.querySelector("#search-output");
const cpuSearchOption = document.querySelector('#search-backend option[value="cpu"]');
const solveButton = document.querySelector("#solve-unit");
const stopSolveButton = document.querySelector("#stop-solve");
const solveOutput = document.querySelector("#solve-output");
let worker;
let workerMode;
let solveWorker;
let solveStopped = false;

function updateSearchBackends() {
  const gpuRequired = Number(document.querySelector("#search-length").value) > 6;
  cpuSearchOption.disabled = gpuRequired;
  if (gpuRequired && document.querySelector("#search-backend").value === "cpu")
    document.querySelector("#search-backend").value = "auto";
}

document.querySelector("#search-length").addEventListener("change", updateSearchBackends);
updateSearchBackends();

async function apiJson(path, body) {
  const response = await fetch(path, {
    method: "POST", credentials: "same-origin",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Server returned ${response.status}: ${(await response.json()).error ?? "request failed"}`);
  return response.status === 204 ? null : response.json();
}

async function waitForReplayEvidence(runId, submissionId) {
  for (let attempt = 0; attempt < 80 && !solveStopped; attempt += 1) {
    const response = await fetch(`/api/runs/${encodeURIComponent(runId)}`, { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) throw new Error(`Status request returned ${response.status}`);
    const status = await response.json();
    const evidence = status.evidence.find(item => item.submissionId === submissionId);
    if (evidence?.intervalReported && evidence.winners.every(winner => winner.replayState === "replayed" || winner.replayState === "rejected"))
      return evidence;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return null;
}

solveButton.addEventListener("click", async () => {
  solveStopped = false;
  solveButton.disabled = true;
  stopSolveButton.disabled = false;
  solveOutput.textContent = "Preparing your guest session and creating a 100-candidate run…";
  try {
    await apiJson("/api/guest-session", {});
    if (solveStopped) return;
    const { run } = await apiJson("/api/runs", { campaignId: "demo-length-2", candidateAllowance: "100" });
    if (solveStopped) return;
    const lease = await apiJson(`/api/runs/${encodeURIComponent(run.runId)}/lease`, {
      requestId: crypto.randomUUID(), requestedCandidates: "100",
    });
    if (solveStopped) return;
    const { assignment } = lease;
    if (!assignment) throw new Error(`Run has no lease available (${lease.status ?? "exhausted"})`);
    solveOutput.textContent = `Evaluating assigned IDs ${assignment.interval.startId}–${BigInt(assignment.interval.endId) - 1n}…`;
    solveWorker?.terminate();
    solveWorker = new Worker(new URL("./evaluator-worker.js", import.meta.url), { type: "module" });
    solveWorker.onmessage = async ({ data }) => {
      if (data.type === "solve-progress") {
        solveOutput.textContent = `Evaluated ${data.completed} / ${data.total} assigned IDs…`;
      } else if (data.type === "solve-result") {
        stopSolveButton.disabled = true;
        solveOutput.textContent = "All assigned IDs are complete. Submitting the complete result…";
        try {
          const response = await apiJson(`/api/runs/${encodeURIComponent(run.runId)}/results`, {
            submissionId: crypto.randomUUID(), assignment, result: data.result, contentHash: data.contentHash,
          });
          if (!solveStopped) solveOutput.textContent = `Received — pending validation\n${JSON.stringify({
            runId: run.runId, receipt: response.receipt.submissionId,
            interval: assignment.interval, outcomes: data.result.outcomes,
            bestScore: data.result.bestScore, winners: data.result.winners,
          }, null, 2)}`;
          const evidence = await waitForReplayEvidence(run.runId, response.receipt.submissionId);
          if (evidence && !solveStopped) {
            const rejected = evidence.winners.filter(winner => winner.replayState === "rejected").length;
            solveOutput.textContent += `\nInterval reported. Winner replays: ${evidence.winners.length - rejected} replayed, ${rejected} rejected. Assurance: ${evidence.assurance}.`;
          }
        } catch (error) {
          if (!solveStopped) solveOutput.textContent = `Submission error: ${error.message}`;
        } finally { finishSolve(); }
      } else if (data.type === "error") {
        solveOutput.textContent = `Evaluation error: ${data.message}`;
        finishSolve();
      }
    };
    solveWorker.onerror = event => { solveOutput.textContent = `Worker error: ${event.message}`; finishSolve(); };
    solveWorker.postMessage({ type: "solve-unit", assignment });
  } catch (error) {
    if (!solveStopped) solveOutput.textContent = `Error: ${error.message}`;
    finishSolve();
  }
});

function finishSolve() {
  solveWorker?.terminate(); solveWorker = undefined;
  solveButton.disabled = false; stopSolveButton.disabled = true;
}

stopSolveButton.addEventListener("click", () => {
  solveStopped = true;
  solveWorker?.terminate(); solveWorker = undefined;
  solveOutput.textContent = "Stopped. No partial unit was submitted.";
  solveButton.disabled = false; stopSolveButton.disabled = true;
});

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
