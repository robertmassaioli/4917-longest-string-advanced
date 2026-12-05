import { decodeProgramId, parseExactDecimal } from "./candidate-range.js";

const output = document.querySelector("#output");
const start = document.querySelector("#start");
const cancel = document.querySelector("#cancel");
let worker;

start.addEventListener("click", () => {
  try {
    const length = Number(document.querySelector("#length").value);
    const id = parseExactDecimal(document.querySelector("#id").value, "candidate ID").toString();
    decodeProgramId(id, length);
    worker?.terminate();
    worker = new Worker(new URL("./evaluator-worker.js", import.meta.url), { type: "module" });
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
        worker.terminate(); worker = undefined; start.disabled = false; cancel.disabled = true;
      }
    };
    worker.postMessage({ type: "evaluate", id, length, backend: document.querySelector("#backend").value,
      gpuBudget: 128, cpuBudget: 250000 });
  } catch (error) { output.textContent = error.message; }
});

cancel.addEventListener("click", () => {
  worker?.postMessage({ type: "cancel" });
  worker?.terminate(); worker = undefined;
  start.disabled = false; cancel.disabled = true;
  output.textContent = "Cancelled. The candidate was not completed.";
});
