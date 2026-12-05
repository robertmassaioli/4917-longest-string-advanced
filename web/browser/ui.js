import { decodeProgramId, parseExactDecimal } from "./candidate-range.js";

const output = document.querySelector("#output");
const start = document.querySelector("#start");
const cancel = document.querySelector("#cancel");
const search = document.querySelector("#search");
const searchOutput = document.querySelector("#search-output");
const cpuSearchOption = document.querySelector('#search-backend option[value="cpu"]');
let worker;
let workerMode;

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
