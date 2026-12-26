import { encodeErrorDiagnostic } from "./error-diagnostic.js";
import { partitionCandidateInterval, resolveCpuWorkerCount } from "../../../cpu-worker-pool.js";

const CALIBRATION_TIMEOUT_MS = 15_000;
const SPEED_TEST_LENGTH = 16;
const SPEED_TEST_BACKEND_SECONDS = 30;
const SPEED_TEST_WASM_SHORT_SECONDS = 10;
const SPEED_TEST_SIGNIFICANT_SLOWDOWN_RATIO = 2;
const SPEED_TEST_GRAPH_SAMPLE_SECONDS = 0.1;
const SPEED_TEST_RATE_SMOOTHING = 0.35;
// CPU speed varies greatly between ranges. The start of this one runs at close to the
// average speed of 150 random ranges; an easy range would make plans too hopeful.
const SAMPLE_PREFIX_START = 0xdcfffd9n << 36n;
const FULL_RANGE_SIZE = 1n << 36n;
// The device check only has to prove an evaluator works, so each gets a sample
// it finishes quickly.
const PROBE_SIZE = { webgpu: 65_536n, cpu: 4_096n };
let sampleIndex = 0n;

function workerErrorFromMessage(message) {
  const raw = String(message || "Worker failed");
  const firstLine = raw.split("\n", 1)[0].replace(/^Error:\s*/, "").trim();
  const frame = raw.match(/(?:at\s+[^\n(]*\s*\()?((?:https?:\/\/[^\s)]+)?\/evaluator-worker\.js):(\d+):(\d+)\)?/);
  const error = new Error(firstLine || "Worker failed");
  if (frame) {
    const file = frame[1].startsWith("http") ? new URL(frame[1]).pathname.split("/").pop() : frame[1];
    error.diagnosticDetail = { message: firstLine, file, line: Number(frame[2]), column: Number(frame[3]) };
  }
  return error;
}

/**
 * Runs part of a real length-16 assignment through the workers, and the code,
 * that a campaign run uses. A speed test takes the full range, which outlasts
 * the timed window, so the workers stay busy until the caller stops them.
 */
function runBenchmark({ backend, workerCount = 1, timeoutMs = CALIBRATION_TIMEOUT_MS,
  WorkerImpl, onProgress, signal, fullRange = false }) {
  return new Promise((resolve, reject) => {
    const gpu = backend === "webgpu";
    const evaluator = gpu ? "webgpu" : "wasm-cpu";
    const concurrency = backend === "cpu-multicore" ? workerCount : 1;
    const sampleKind = fullRange ? "full 9-nibble suffix range" : "short length-16 device probe";
    const sampleSize = fullRange ? FULL_RANGE_SIZE : PROBE_SIZE[gpu ? "webgpu" : "cpu"];
    const sampleId = sampleIndex++;
    const startId = SAMPLE_PREFIX_START + (fullRange ? 0n : (sampleId * sampleSize) % FULL_RANGE_SIZE);
    const intervals = partitionCandidateInterval(startId.toString(), (startId + sampleSize).toString(), concurrency);
    const workers = [];
    const progress = new Map();
    const results = new Map();
    const startedAt = performance.now();
    // Only the GPU path reports its own timing.
    const secondsFor = seconds => seconds ?? Math.max((performance.now() - startedAt) / 1000, 0.001);
    let settled = false;
    let timeout;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      for (const worker of workers) worker.terminate();
      callback(value);
    };
    const abort = () => finish(reject, new DOMException("Device check cancelled", "AbortError"));
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener("abort", abort, { once: true });
    timeout = setTimeout(() => finish(reject, new Error(`${backend} check exceeded ${timeoutMs / 1000} seconds`)), timeoutMs);
    try {
      intervals.forEach((interval, index) => {
        const worker = new WorkerImpl("/evaluator-worker.js", { type: "module" });
        workers.push(worker);
        worker.onmessage = ({ data }) => {
          if (data.type === "solve-progress") {
            progress.set(index, { processed: Number(data.completed), elapsedSeconds: secondsFor(data.elapsedSeconds) });
            const latest = [...progress.values()];
            const elapsedSeconds = Math.max(...latest.map(item => item.elapsedSeconds));
            const processed = latest.reduce((sum, item) => sum + item.processed, 0);
            onProgress?.(backend, { ...data, backend: evaluator, sampleKind, elapsedSeconds, processed,
              total: Number(sampleSize), rate: elapsedSeconds > 0 ? Math.round(processed / elapsedSeconds) : 0 });
          } else if (data.type === "solve-result") {
            results.set(index, {
              candidates: data.benchmarkCandidateCount ?? Number(BigInt(interval.endId) - BigInt(interval.startId)),
              elapsedSeconds: secondsFor(data.benchmarkElapsedSeconds) });
            if (results.size < intervals.length) return;
            const elapsedSeconds = Math.max(...[...results.values()].map(result => result.elapsedSeconds));
            const candidates = [...results.values()].reduce((sum, result) => sum + result.candidates, 0);
            finish(resolve, { backend: evaluator, sampleKind, length: SPEED_TEST_LENGTH,
              rate: Math.round(candidates / elapsedSeconds), elapsedSeconds, candidates });
          } else if (data.type === "error") finish(reject, workerErrorFromMessage(data.message));
          else if (data.type === "solve-cancelled" || data.type === "solve-time-expired")
            finish(reject, new Error(data.type));
        };
        worker.onerror = event => {
          event.preventDefault?.();
          const error = event.error instanceof Error ? event.error : new Error(event.message || `${backend} worker failed`);
          error.diagnosticDetail = { message: error.message || event.message,
            file: event.filename ? new URL(event.filename, globalThis.location?.href).pathname.split("/").pop() : "/evaluator-worker.js",
            line: event.lineno, column: event.colno };
          finish(reject, error);
        };
        const jobId = `device-check-length16-${fullRange ? "full-range" : sampleId}-${index}`;
        worker.postMessage({ type: "solve-unit", backend: gpu ? "gpu" : "cpu", intensity: "high",
          remainingMs: null, deadlineEpochMs: null,
          assignment: { protocolVersion: 3, kind: "assigned-interval", jobId, campaignId: "device-check-length16",
            runId: "device-check-length16", length: SPEED_TEST_LENGTH, interval, lease: { generation: "1" },
            evaluator: { semanticsRevision: "4917-machine-v1", buildId: "device-check" } } });
      });
    } catch (error) {
      error.diagnosticDetail ??= { message: error.message, file: "/evaluator-worker.js", line: 0, column: 0 };
      finish(reject, error);
    }
  });
}

async function measureBackend(backend, { WorkerImpl, onProgress, signal, durationSeconds, workerCount = 1,
  comparisonRate = null, shortDurationSeconds = SPEED_TEST_WASM_SHORT_SECONDS }) {
  // Setup is timed as part of one long assigned-range run, as in a real run.
  let measuredSeconds = 0;
  const measurementStartedAt = performance.now();
  const elapsedSinceStart = () => Math.max(0, (performance.now() - measurementStartedAt) / 1000);
  let targetDurationSeconds = comparisonRate > 0
    ? Math.min(shortDurationSeconds, durationSeconds) : durationSeconds;
  let candidates = 0;
  let evaluator = "";
  let latestRate = 0;
  // Keep a separate, fixed-cadence graph buffer for the whole timed phase.
  // Worker progress is irregular (and restarts if a sample finishes early),
  // so store the latest interval rate on a stable 100 ms timeline instead of
  // drawing directly from worker messages or trimming older points.
  const graphBuffer = [];
  let nextGraphSampleSeconds = SPEED_TEST_GRAPH_SAMPLE_SECONDS;
  const recordPoint = (elapsedSeconds, rate) => {
    if (!Number.isFinite(rate) || rate <= 0) return;
    const through = Math.min(durationSeconds, elapsedSeconds);
    while (nextGraphSampleSeconds <= through + 1e-9) {
      graphBuffer.push({ elapsedSeconds: Number(nextGraphSampleSeconds.toFixed(2)), candidatesPerSecond: rate });
      nextGraphSampleSeconds += SPEED_TEST_GRAPH_SAMPLE_SECONDS;
    }
  };
  const considerWasmDuration = (currentRate, elapsedSeconds) => {
    if (backend === "webgpu" || !(comparisonRate > 0) || targetDurationSeconds >= durationSeconds
      || elapsedSeconds < targetDurationSeconds) return;
    const significantlySlower = currentRate * SPEED_TEST_SIGNIFICANT_SLOWDOWN_RATIO <= comparisonRate;
    targetDurationSeconds = significantlySlower ? Math.min(shortDurationSeconds, durationSeconds) : durationSeconds;
  };
  const report = (extra = {}) => onProgress?.({ backend, evaluator, measuredSeconds,
    durationSeconds: targetDurationSeconds, candidates, rate: latestRate, history: [...graphBuffer], ...extra });
  let smoothedSampleRate = null;
  let activeSampleAbort = null;
  let latestSampleCandidates = 0;
  let activeSampleReachedDuration = false;
  const clockTimer = setInterval(() => {
    const elapsed = elapsedSinceStart();
    considerWasmDuration(latestRate, elapsed);
    measuredSeconds = Math.min(elapsed, targetDurationSeconds);
    recordPoint(measuredSeconds, latestRate);
    report({ measuredSeconds, candidates: candidates + latestSampleCandidates, rate: latestRate });
    if (elapsed >= targetDurationSeconds) {
      activeSampleReachedDuration = true;
      activeSampleAbort?.abort();
    }
  }, SPEED_TEST_GRAPH_SAMPLE_SECONDS * 1000);
  report();
  try {
    while (measuredSeconds < targetDurationSeconds) {
      if (signal?.aborted) throw new DOMException("Speed test cancelled", "AbortError");
      const sampleAbort = new AbortController();
      activeSampleAbort = sampleAbort;
      activeSampleReachedDuration = false;
      latestSampleCandidates = 0;
      const sampleStartedAt = elapsedSinceStart();
      const abortFromCaller = () => sampleAbort.abort();
      signal?.addEventListener("abort", abortFromCaller, { once: true });
      let latestProgress = null;
      let previousProgress = null;
      try {
        const sample = await runBenchmark({
          backend, timeoutMs: (durationSeconds + 15) * 1000,
          workerCount, WorkerImpl, signal: sampleAbort.signal, fullRange: true,
          onProgress: (_workerBackend, progress) => {
            latestProgress = progress;
            if (previousProgress) {
              const elapsedDelta = (progress.elapsedSeconds ?? 0) - previousProgress.elapsedSeconds;
              const candidateDelta = (progress.processed ?? 0) - previousProgress.processed;
              if (elapsedDelta > 0 && candidateDelta >= 0) {
                const intervalRate = candidateDelta / elapsedDelta;
                smoothedSampleRate = smoothedSampleRate === null ? intervalRate
                  : smoothedSampleRate * (1 - SPEED_TEST_RATE_SMOOTHING) + intervalRate * SPEED_TEST_RATE_SMOOTHING;
                latestRate = Math.round(smoothedSampleRate);
              }
            }
            previousProgress = { elapsedSeconds: progress.elapsedSeconds ?? 0, processed: progress.processed ?? 0 };
            const totalProgressSeconds = elapsedSinceStart();
            latestSampleCandidates = progress.processed ?? 0;
            evaluator = progress.backend ?? evaluator;
            if (smoothedSampleRate === null) latestRate = Math.round(progress.rate ?? 0);
            recordPoint(totalProgressSeconds, latestRate);
            considerWasmDuration(latestRate, totalProgressSeconds);
            report({ measuredSeconds: Math.min(totalProgressSeconds, targetDurationSeconds),
              candidates: candidates + (progress.processed ?? 0), rate: latestRate });
            if (totalProgressSeconds >= targetDurationSeconds) {
              activeSampleReachedDuration = true;
              sampleAbort.abort();
            }
          },
        });
        activeSampleAbort = null;
        evaluator = sample.backend;
        const elapsed = elapsedSinceStart() - sampleStartedAt;
        considerWasmDuration(sample.rate, elapsedSinceStart());
        const remaining = Math.max(0, targetDurationSeconds - sampleStartedAt);
        const measured = Math.min(elapsed, remaining);
        measuredSeconds = Math.min(sampleStartedAt + measured, targetDurationSeconds);
        candidates += elapsed > remaining || measured < sample.elapsedSeconds
          ? Math.round(sample.rate * measured) : sample.candidates;
        latestSampleCandidates = 0;
        if (!latestProgress) latestRate = sample.rate;
        recordPoint(measuredSeconds, latestProgress ? latestRate : sample.rate);
        if (measuredSeconds >= targetDurationSeconds && graphBuffer.at(-1)?.elapsedSeconds !== Number(measuredSeconds.toFixed(2))) {
          graphBuffer.push({ elapsedSeconds: Number(measuredSeconds.toFixed(2)), candidatesPerSecond: latestProgress ? latestRate : sample.rate });
        }
        report();
      } catch (error) {
        if (!activeSampleReachedDuration) throw error;
        const elapsed = Math.max(0, elapsedSinceStart() - sampleStartedAt);
        const remaining = Math.max(0, targetDurationSeconds - sampleStartedAt);
        measuredSeconds = Math.min(sampleStartedAt + elapsed, targetDurationSeconds);
        candidates += elapsed > remaining
          ? Math.round((latestProgress?.rate ?? 0) * remaining)
          : latestProgress?.processed ?? 0;
        latestSampleCandidates = 0;
        evaluator = latestProgress?.backend ?? evaluator;
        recordPoint(measuredSeconds, latestRate);
        if (measuredSeconds >= targetDurationSeconds && graphBuffer.at(-1)?.elapsedSeconds !== Number(measuredSeconds.toFixed(2))) {
          graphBuffer.push({ elapsedSeconds: Number(measuredSeconds.toFixed(2)), candidatesPerSecond: latestRate });
        }
        report();
      } finally {
        activeSampleAbort = null;
        signal?.removeEventListener("abort", abortFromCaller);
      }
    }
  } finally {
    clearInterval(clockTimer);
  }
  return { backend, evaluator, rate: Math.round(candidates / measuredSeconds), elapsedSeconds: measuredSeconds,
    candidates, length: SPEED_TEST_LENGTH, sampleKind: "full 9-nibble suffix range",
    history: graphBuffer };
}

/** Measures WebGPU first, then WASM; WASM that is at least 2x slower than GPU is capped at 10 seconds. */
export async function runSpeedTest({ WorkerImpl = Worker, onProgress, signal, durationSeconds = SPEED_TEST_BACKEND_SECONDS,
  cpuWorkerSetting = "auto", hardwareConcurrency = globalThis.navigator?.hardwareConcurrency,
  secureContext = globalThis.isSecureContext === true } = {}) {
  if (typeof WorkerImpl !== "function") throw new Error("Web Workers are not available in this browser");
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 30)
    throw new RangeError("Speed test duration per backend must be between 1 and 30 seconds");
  const results = {};
  const histories = {};
  const configuredCpuWorkers = resolveCpuWorkerCount(cpuWorkerSetting, hardwareConcurrency);
  const automaticCpuWorkers = resolveCpuWorkerCount("auto", hardwareConcurrency);
  // A previous recommendation can save "1" as the selected run setting. Keep
  // comparing multicore when the machine supports it, or that saved choice
  // would permanently hide the multicore result on every later speed test.
  const cpuWorkers = configuredCpuWorkers > 1 ? configuredCpuWorkers : automaticCpuWorkers;
  const backends = cpuWorkers > 1 ? ["webgpu", "cpu", "cpu-multicore"] : ["webgpu", "cpu"];
  for (const backend of backends) {
    if (signal?.aborted) throw new DOMException("Speed test cancelled", "AbortError");
    try {
      results[backend] = await measureBackend(backend, { WorkerImpl, signal, durationSeconds,
        workerCount: backend === "cpu-multicore" ? cpuWorkers : 1,
        comparisonRate: backend.startsWith("cpu") ? results.webgpu?.rate : null,
        shortDurationSeconds: SPEED_TEST_WASM_SHORT_SECONDS,
        onProgress: progress => {
        histories[backend] = progress.history;
        onProgress?.({ ...progress, workerCount: backend === "cpu-multicore" ? cpuWorkers : 1,
          histories: { ...histories } });
      } });
    }
    catch (error) {
      if (error.name === "AbortError") throw error;
      const insecureContext = backend === "webgpu" && !secureContext;
      const reason = insecureContext
        ? "This page is using an insecure HTTP connection. WebGPU requires HTTPS; open the HTTPS link to test GPU acceleration."
        : backend === "webgpu" && /webgpu unavailable in this worker/i.test(error.message)
          ? "WebGPU isn’t available in this browser’s compute worker."
        : `${backend === "cpu-multicore" ? "Multicore WASM CPU" : backend === "cpu" ? "WASM CPU" : "WebGPU"} speed test could not complete.`;
      results[backend] = { backend, history: histories[backend] ?? [], reason, diagnostic: encodeErrorDiagnostic(insecureContext ? new Error(reason) : error, {
        code: insecureContext ? "INSECURE_CONTEXT" : backend.startsWith("cpu") ? "CPU_SPEED_TEST" : "WEBGPU_SPEED_TEST",
        detail: { ...error.diagnosticDetail, message: reason },
      }) };
    }
  }
  const cpuChoices = [results.cpu, results["cpu-multicore"]].filter(result => result?.rate > 0);
  const fastestCpu = cpuChoices.sort((left, right) => right.rate - left.rate)[0];
  const fastestBackend = [fastestCpu, results.webgpu].filter(result => result?.rate > 0)
    .sort((left, right) => right.rate - left.rate)[0] ?? null;
  const recommendedBackend = fastestBackend === results.webgpu ? "gpu" : fastestBackend ? "cpu" : null;
  return {
    cpu: results.cpu, cpuMulticore: results["cpu-multicore"] ?? null, cpuWorkers,
    fastestCpuBackend: fastestCpu === results["cpu-multicore"] ? "cpu-multicore" : fastestCpu ? "cpu" : null,
    fastestBackend: recommendedBackend,
    gpu: results.webgpu, recommendedBackend, length: SPEED_TEST_LENGTH,
    environmentNotice: secureContext ? "" : "This page is using an insecure HTTP connection. WebGPU requires HTTPS; open the HTTPS link to test GPU acceleration.",
  };
}

/** Runs a short length-16 range through the same evaluator workers used for real work. */
export async function runDeviceDetection({ WorkerImpl = Worker, onProgress, signal,
  secureContext = globalThis.isSecureContext === true } = {}) {
  if (typeof WorkerImpl !== "function") throw new Error("Web Workers are not available in this browser");
  const cpu = await runBenchmark({ backend: "cpu", WorkerImpl, onProgress, signal }).catch(error => {
    if (error.name === "AbortError") throw error;
    return { available: false, reason: error.message, cause: error };
  });
  const gpu = await runBenchmark({ backend: "webgpu", WorkerImpl, onProgress, signal }).catch(error => {
    if (error.name === "AbortError") throw error;
    const unavailableInWorker = /webgpu unavailable in this worker/i.test(error.message);
    const insecureContext = !secureContext;
    const reason = insecureContext
      ? "This page is using an insecure HTTP connection. WebGPU requires HTTPS; open the HTTPS link to test GPU acceleration."
      : unavailableInWorker
        ? "WebGPU isn’t available in this browser’s compute worker."
        : "The WebGPU device check could not complete.";
    return {
      available: false,
      reason,
      diagnostic: encodeErrorDiagnostic(insecureContext ? new Error(reason) : error, {
        code: insecureContext ? "INSECURE_CONTEXT" : "WEBGPU_CHECK",
        detail: { ...error.diagnosticDetail, message: reason },
      }),
    };
  });
  const cpuReason = cpu.reason ? "The WASM CPU evaluator could not start in this browser." : "";
  return {
    cpu: { available: Boolean(cpu.rate), ...(!cpu.rate ? { reason: cpuReason,
      diagnostic: encodeErrorDiagnostic(cpu.cause ?? new Error(cpuReason), {
        code: "CPU_CHECK", detail: { ...cpu.cause?.diagnosticDetail, message: cpuReason },
      }) } : {}) },
    gpu: { available: Boolean(gpu.rate), ...(!gpu.rate ? { reason: gpu.reason, diagnostic: gpu.diagnostic } : {}) },
    environmentNotice: secureContext ? "" : "This page is using an insecure HTTP connection. WebGPU requires HTTPS.",
  };
}
