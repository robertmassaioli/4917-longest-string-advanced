import { encodeErrorDiagnostic } from "./error-diagnostic.js";
import { partitionCandidateInterval, resolveCpuWorkerCount } from "../../../cpu-worker-pool.js";

const CALIBRATION_TIMEOUT_MS = 15_000;
const SPEED_TEST_LENGTH = 16;
const SPEED_TEST_BACKEND_SECONDS = 30;
// One round visits every place once. Only whole rounds count, so every backend is
// always measured on the same places.
const SPEED_TEST_ROUND_SECONDS = 10;
const SPEED_TEST_SIGNIFICANT_SLOWDOWN_RATIO = 2;
const SPEED_TEST_GRAPH_SAMPLE_SECONDS = 0.1;
const SPEED_TEST_LIVE_WINDOW_SECONDS = 1;
export const SPEED_TEST_PLACE_SIZE = 1n << 32n;
// Speed varies more than 10-fold between places, and an easy place for the CPU can be
// a hard one for WebGPU. These five were chosen from 160 random places in ranges the
// server hands out, because their average time per program is within 1% of the average
// of all 160 for WebGPU, and for WASM with one worker and with eight.
export const SPEED_TEST_PLACES = [0xa987f547dea00000n, 0x723ee6a276100000n, 0x9a1d9927d6600000n,
  0x2e9639a268900000n, 0x269832a8e3c00000n];
const SPEED_TEST_SAMPLE_KIND = "places across the search space";
// The device check only has to prove an evaluator works, so each gets a sample
// it finishes quickly.
const PROBE_START = 0xdcfffd9n << 36n;
const PROBE_SIZE = { webgpu: 65_536n, cpu: 4_096n };
let probeIndex = 0n;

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
 * Starts the workers, and the code, that a campaign run uses on `[startId, endId)`.
 * Returns a function that stops them; no message is delivered after that.
 */
function startWorkers({ backend, workerCount, startId, endId, jobId, WorkerImpl, onMessage, onError }) {
  const gpu = backend === "webgpu";
  const workers = [];
  let stopped = false;
  const stop = () => {
    stopped = true;
    for (const worker of workers) worker.terminate();
  };
  const fail = error => { if (!stopped) onError(error); };
  try {
    partitionCandidateInterval(startId.toString(), endId.toString(), workerCount).forEach((interval, index) => {
      const worker = new WorkerImpl("/evaluator-worker.js", { type: "module" });
      workers.push(worker);
      worker.onmessage = ({ data }) => {
        if (stopped) return;
        if (data.type === "error") fail(workerErrorFromMessage(data.message));
        else if (data.type === "solve-cancelled" || data.type === "solve-time-expired") fail(new Error(data.type));
        else onMessage(index, data, Number(BigInt(interval.endId) - BigInt(interval.startId)));
      };
      worker.onerror = event => {
        event.preventDefault?.();
        const error = event.error instanceof Error ? event.error : new Error(event.message || `${backend} worker failed`);
        error.diagnosticDetail = { message: error.message || event.message,
          file: event.filename ? new URL(event.filename, globalThis.location?.href).pathname.split("/").pop() : "/evaluator-worker.js",
          line: event.lineno, column: event.colno };
        fail(error);
      };
      worker.postMessage({ type: "solve-unit", backend: gpu ? "gpu" : "cpu", intensity: "high",
        remainingMs: null, deadlineEpochMs: null,
        assignment: { protocolVersion: 3, kind: "assigned-interval", jobId: `${jobId}-${index}`,
          campaignId: "device-check-length16", runId: "device-check-length16", length: SPEED_TEST_LENGTH, interval,
          lease: { generation: "1" }, evaluator: { semanticsRevision: "4917-machine-v1", buildId: "device-check" } } });
    });
  } catch (error) {
    error.diagnosticDetail ??= { message: error.message, file: "/evaluator-worker.js", line: 0, column: 0 };
    fail(error);
  }
  return stop;
}

/** Runs `start(finish, fail)` until it settles, times out or is aborted, then calls the stop function it returned. */
function runUntilSettled({ signal, timeoutMs, timeoutMessage, abortMessage }, start) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stop;
    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      stop?.();
      callback(value);
    };
    const abort = () => settle(reject, new DOMException(abortMessage, "AbortError"));
    const timeout = setTimeout(() => settle(reject, new Error(timeoutMessage)), timeoutMs);
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener("abort", abort, { once: true });
    stop = start(value => settle(resolve, value), error => settle(reject, error));
    if (settled) stop();
  });
}

/** Proves an evaluator works by finishing a very short piece of a real range. */
function runProbe({ backend, WorkerImpl, onProgress, signal }) {
  const size = PROBE_SIZE[backend];
  const startId = PROBE_START + (probeIndex++ * size) % (1n << 36n);
  return runUntilSettled({ signal, timeoutMs: CALIBRATION_TIMEOUT_MS, abortMessage: "Device check cancelled",
    timeoutMessage: `${backend} check exceeded ${CALIBRATION_TIMEOUT_MS / 1000} seconds` },
  (finish, fail) => startWorkers({ backend, workerCount: 1, startId, endId: startId + size,
    jobId: `device-check-length16-${startId}`, WorkerImpl, onError: fail,
    onMessage: (_index, data) => {
      if (data.type === "solve-progress") onProgress?.(backend, data);
      else if (data.type === "solve-result") finish({ available: true });
    } }));
}

/**
 * Programs per second from one worker's reports, over about the last `windowSeconds`.
 * Counting from a report leaves out the time the worker took to start.
 */
function reportedRate(reports, windowSeconds = Infinity) {
  if (reports.length < 2) return null;
  const last = reports.at(-1);
  const first = reports.findLast(report => last.seconds - report.seconds >= windowSeconds) ?? reports[0];
  return last.seconds > first.seconds ? (last.processed - first.processed) / (last.seconds - first.seconds) : null;
}

/**
 * Workers search equal shares of the same work, so slow shares count for more:
 * this is the speed at which they finish it, not the sum of their speeds.
 */
function combinedRate(rates) {
  return rates.length ** 2 / rates.reduce((sum, rate) => sum + 1 / rate, 0);
}

/** Searches one place for about `seconds` and returns its speed in programs per second. */
function measurePlace({ backend, workerCount, startId, seconds, WorkerImpl, signal, onUpdate, clock }) {
  return runUntilSettled({ signal, timeoutMs: (seconds + 15) * 1000, abortMessage: "Speed test cancelled",
    timeoutMessage: `${backend} speed test exceeded its time limit` }, (finish, fail) => {
    const startedAt = performance.now();
    const secondsSinceStart = () => (performance.now() - startedAt) / 1000;
    const workers = Array.from({ length: workerCount }, () => ({ reports: [], finishedRate: null }));
    const rates = windowSeconds => {
      const values = workers.map(worker => worker.finishedRate ?? reportedRate(worker.reports, windowSeconds));
      return values.every(rate => rate > 0) ? values : null;
    };
    // A slow start can use up the time, so also wait until every reading is long enough to trust.
    const longEnough = ({ reports, finishedRate }) => finishedRate !== null
      || (reports.length > 1 && reports.at(-1).seconds - reports[0].seconds >= seconds / 2);
    const finishWhenMeasured = () => {
      const finished = workers.every(worker => worker.finishedRate !== null);
      if (!finished && !(secondsSinceStart() >= seconds && workers.every(longEnough))) return;
      finish(combinedRate(rates()));
    };
    clock.onTick = finishWhenMeasured;
    const stop = startWorkers({ backend, workerCount, startId, endId: startId + SPEED_TEST_PLACE_SIZE,
      jobId: `device-check-length16-${startId}`, WorkerImpl, onError: fail,
      onMessage: (index, data, shareSize) => {
        const worker = workers[index];
        // Only the GPU reports its own time.
        if (data.type === "solve-progress") {
          const report = { seconds: data.elapsedSeconds ?? secondsSinceStart(), processed: Number(data.completed) };
          // A heartbeat during a long GPU batch reports no new work, so it can't time any.
          if (report.processed > (worker.reports.at(-1)?.processed ?? 0)) worker.reports.push(report);
        } else if (data.type === "solve-result") {
          worker.finishedRate = data.benchmarkElapsedSeconds > 0
            ? (data.benchmarkCandidateCount ?? shareSize) / data.benchmarkElapsedSeconds
            : reportedRate(worker.reports) ?? shareSize / Math.max(secondsSinceStart(), 0.001);
          worker.processed = data.benchmarkCandidateCount ?? shareSize;
        } else return;
        const live = rates(SPEED_TEST_LIVE_WINDOW_SECONDS);
        onUpdate({ liveRate: live && combinedRate(live),
          processed: workers.reduce((sum, { processed, reports }) => sum + (processed ?? reports.at(-1)?.processed ?? 0), 0) });
        finishWhenMeasured();
      } });
    return () => { clock.onTick = null; stop(); };
  });
}

async function measureBackend(backend, { WorkerImpl, onProgress, signal, durationSeconds, places,
  workerCount = 1, comparisonRate = null }) {
  const evaluator = backend === "webgpu" ? "webgpu" : "wasm-cpu";
  const startedAt = performance.now();
  const elapsedSeconds = () => Math.max(0, (performance.now() - startedAt) / 1000);
  const roundSeconds = Math.min(SPEED_TEST_ROUND_SECONDS, durationSeconds);
  const rounds = Math.max(1, Math.round(durationSeconds / roundSeconds));
  let targetSeconds = comparisonRate > 0 ? roundSeconds : durationSeconds;
  let liveRate = 0;
  let finishedCandidates = 0;
  let placeCandidates = 0;
  // Seconds per program at each place. Averaging these, not the speeds, gives the
  // speed over equal amounts of work; averaging speeds would favour easy places.
  const samples = [];
  const averageRate = () => samples.length ? Math.round(samples.length / samples.reduce((sum, value) => sum + value, 0)) : 0;
  // Worker reports are irregular, so the graph stores the live speed every 100 ms instead.
  const history = [];
  let nextPointSeconds = SPEED_TEST_GRAPH_SAMPLE_SECONDS;
  const recordPoints = () => {
    if (!(liveRate > 0)) return;
    const through = Math.min(durationSeconds, elapsedSeconds());
    while (nextPointSeconds <= through + 1e-9) {
      history.push({ elapsedSeconds: Number(nextPointSeconds.toFixed(2)), candidatesPerSecond: liveRate });
      nextPointSeconds += SPEED_TEST_GRAPH_SAMPLE_SECONDS;
    }
  };
  const report = () => {
    recordPoints();
    onProgress?.({ backend, evaluator, measuredSeconds: Math.min(elapsedSeconds(), targetSeconds),
      durationSeconds: targetSeconds, candidates: finishedCandidates + placeCandidates, rate: liveRate,
      history: [...history] });
  };
  const clock = { onTick: null };
  const clockTimer = setInterval(() => { report(); clock.onTick?.(); }, SPEED_TEST_GRAPH_SAMPLE_SECONDS * 1000);
  report();
  try {
    for (let round = 0; round < rounds; round++) {
      if (round === 1 && comparisonRate > 0) {
        if (averageRate() * SPEED_TEST_SIGNIFICANT_SLOWDOWN_RATIO <= comparisonRate) break;
        targetSeconds = durationSeconds;
      }
      for (const startId of places) {
        const rate = await measurePlace({ backend, workerCount, startId, seconds: roundSeconds / places.length,
          WorkerImpl, signal, clock, onUpdate: update => {
            placeCandidates = update.processed;
            if (update.liveRate) liveRate = Math.round(update.liveRate);
            report();
          } });
        samples.push(1 / rate);
        finishedCandidates += placeCandidates;
        placeCandidates = 0;
      }
    }
    report();
  } finally {
    clearInterval(clockTimer);
  }
  return { backend, evaluator, rate: averageRate(), elapsedSeconds: elapsedSeconds(), candidates: finishedCandidates,
    length: SPEED_TEST_LENGTH, sampleKind: `${places.length} ${SPEED_TEST_SAMPLE_KIND}`, history };
}

/**
 * Measures WebGPU first, then WASM, at the same places. WASM that is at least 2x
 * slower than WebGPU after one 10-second round stops there.
 */
export async function runSpeedTest({ WorkerImpl = Worker, onProgress, signal, durationSeconds = SPEED_TEST_BACKEND_SECONDS,
  cpuWorkerSetting = "auto", hardwareConcurrency = globalThis.navigator?.hardwareConcurrency,
  secureContext = globalThis.isSecureContext === true, places = SPEED_TEST_PLACES } = {}) {
  if (typeof WorkerImpl !== "function") throw new Error("Web Workers are not available in this browser");
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 30)
    throw new RangeError("Speed test duration per backend must be between 1 and 30 seconds");
  const results = {};
  const histories = {};
  // The measured speed of each finished backend, for display while the rest run.
  const averages = {};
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
      results[backend] = await measureBackend(backend, { WorkerImpl, signal, durationSeconds, places,
        workerCount: backend === "cpu-multicore" ? cpuWorkers : 1,
        comparisonRate: backend.startsWith("cpu") ? results.webgpu?.rate : null,
        onProgress: progress => {
          histories[backend] = progress.history;
          onProgress?.({ ...progress, workerCount: backend === "cpu-multicore" ? cpuWorkers : 1,
            histories: { ...histories }, averages: { ...averages } });
        } });
      averages[backend] = results[backend].rate;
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
  const cpu = await runProbe({ backend: "cpu", WorkerImpl, onProgress, signal }).catch(error => {
    if (error.name === "AbortError") throw error;
    return { available: false, reason: error.message, cause: error };
  });
  const gpu = await runProbe({ backend: "webgpu", WorkerImpl, onProgress, signal }).catch(error => {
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
    cpu: { available: cpu.available, ...(!cpu.available ? { reason: cpuReason,
      diagnostic: encodeErrorDiagnostic(cpu.cause ?? new Error(cpuReason), {
        code: "CPU_CHECK", detail: { ...cpu.cause?.diagnosticDetail, message: cpuReason },
      }) } : {}) },
    gpu: { available: gpu.available, ...(!gpu.available ? { reason: gpu.reason, diagnostic: gpu.diagnostic } : {}) },
    environmentNotice: secureContext ? "" : "This page is using an insecure HTTP connection. WebGPU requires HTTPS.",
  };
}
