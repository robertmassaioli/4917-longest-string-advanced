const CALIBRATION_LENGTH = 4;
const CALIBRATION_TIMEOUT_MS = 15_000;

function runBenchmark({ backend, WorkerImpl, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const worker = new WorkerImpl("/evaluator-worker.js", { type: "module" });
    const timeout = setTimeout(() => {
      worker.terminate();
      reject(new Error(`${backend} check exceeded ${CALIBRATION_TIMEOUT_MS / 1000} seconds`));
    }, CALIBRATION_TIMEOUT_MS);
    const abort = () => finish(reject, new DOMException("Device check cancelled", "AbortError"));
    const finish = (callback, value) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      worker.terminate();
      callback(value);
    };
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => {
      if (data.type === "search-progress") onProgress?.(backend, data);
      else if (data.type === "search-result") finish(resolve, {
        backend: data.result.backend, rate: data.result.candidateIdsPerSecond,
        elapsedSeconds: data.result.elapsedSeconds, candidates: data.result.candidateIdsVisited,
      });
      else if (data.type === "error") finish(reject, new Error(data.message));
    };
    worker.onerror = event => finish(reject, new Error(event.message || `${backend} worker failed`));
    worker.postMessage({ type: "search", length: CALIBRATION_LENGTH, backend, chunkSize: 65_536 });
  });
}

/** Runs a short known-size range through the same evaluator workers used for real work. */
export async function runDeviceDetection({ WorkerImpl = Worker, onProgress, signal } = {}) {
  if (typeof WorkerImpl !== "function") throw new Error("Web Workers are not available in this browser");
  const cpu = await runBenchmark({ backend: "cpu", WorkerImpl, onProgress, signal }).catch(error => {
    if (error.name === "AbortError") throw error;
    return { reason: error.message };
  });
  if (!cpu.rate) throw new Error(`The WASM CPU evaluator is unavailable: ${cpu.reason ?? "no results were returned"}`);
  const gpu = await runBenchmark({ backend: "webgpu", WorkerImpl, onProgress, signal }).catch(error => {
    if (error.name === "AbortError") throw error;
    return { reason: error.message };
  });
  return { cpu, gpu, testedCandidates: cpu.candidates, length: CALIBRATION_LENGTH };
}
