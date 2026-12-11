import { spawn } from "node:child_process";
import { chromium } from "@playwright/test";

const countValue = process.argv.find(argument => argument.startsWith("--count="))?.split("=", 2)[1] ?? "65536";
const prefix = process.argv.find(argument => argument.startsWith("--prefix="))?.split("=", 2)[1] ?? "deadbee";
const backend = process.argv.find(argument => argument.startsWith("--backend="))?.split("=", 2)[1] ?? "gpu";
const intensity = process.argv.find(argument => argument.startsWith("--intensity="))?.split("=", 2)[1] ?? "high";
const repeatsValue = process.argv.find(argument => argument.startsWith("--repeats="))?.split("=", 2)[1] ?? "3";
const progressIntervalValue = process.argv.find(argument => argument.startsWith("--progress-interval-ms="))?.split("=", 2)[1] ?? "10000";
const batchSizeValue = process.argv.find(argument => argument.startsWith("--batch-size="))?.split("=", 2)[1] ?? "1048576";
const timeoutValue = process.argv.find(argument => argument.startsWith("--timeout-ms="))?.split("=", 2)[1] ?? "30000";
const count = Number(countValue);
const repeats = Number(repeatsValue);
const progressIntervalMs = Number(progressIntervalValue);
const batchSize = Number(batchSizeValue);
const timeoutMs = Number(timeoutValue);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10)
  throw new RangeError("--repeats must be an integer from 1 through 10");
if (!Number.isInteger(progressIntervalMs) || progressIntervalMs < 10 || progressIntervalMs > 60_000)
  throw new RangeError("--progress-interval-ms must be an integer from 10 through 60000");
if (!Number.isInteger(batchSize) || batchSize < 1024 || batchSize > 1_048_576)
  throw new RangeError("--batch-size must be an integer from 1024 through 1048576");
if (!Number.isInteger(timeoutMs) || timeoutMs < 30_000 || timeoutMs > 1_800_000)
  throw new RangeError("--timeout-ms must be an integer from 30000 through 1800000");
if (!/^[0-9a-fA-F]{7,8}$/.test(prefix)) throw new RangeError("--prefix must contain seven or eight hexadecimal nibbles");
if (!["cpu", "gpu"].includes(backend)) throw new RangeError("--backend must be cpu or gpu");
if (!["low", "balanced", "high"].includes(intensity)) throw new RangeError("--intensity must be low, balanced, or high");

const suffixNibbles = 16 - prefix.length;
const suffixCandidateCount = 1n << BigInt(4 * suffixNibbles);
if (!Number.isSafeInteger(count) || count < 1 || BigInt(count) > suffixCandidateCount)
  throw new RangeError(`--count must be from 1 through this prefix's full ${suffixNibbles}-nibble range (${suffixCandidateCount})`);
const prefixId = BigInt(`0x${prefix}`);
const prefixStart = prefixId << BigInt(4 * suffixNibbles);
const makeAssignment = assignmentCount => ({
  protocolVersion: 3,
  kind: "assigned-interval",
  jobId: "length-16-benchmark",
  campaignId: "length-16-benchmark",
  runId: "length-16-benchmark",
  length: 16,
  interval: { startId: prefixStart.toString(), endId: (prefixStart + BigInt(assignmentCount)).toString() },
  lease: { generation: "1" },
  evaluator: { semanticsRevision: "4917-machine-v1", buildId: "length-16-benchmark" },
});
const assignment = makeAssignment(count);

const server = spawn("python3", ["-m", "http.server", "8137", "--bind", "127.0.0.1"], {
  cwd: new URL(".", import.meta.url),
  stdio: "ignore",
});
let browser;
let progressTimer;
try {
  browser = await chromium.launch({ headless: true,
    args: ["--enable-unsafe-webgpu", "--use-angle=metal"] });
  const page = await browser.newPage();
  let ready = false;
  for (let attempt = 0; attempt < 40 && !ready; ++attempt) {
    try {
      await page.goto("http://127.0.0.1:8137/index.html", { waitUntil: "domcontentloaded", timeout: 1000 });
      ready = true;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  if (!ready) throw new Error("local browser benchmark server did not start");
  if (backend === "gpu") {
    const adapterAvailable = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter()));
    if (!adapterAvailable) throw new Error("Chromium did not expose a WebGPU adapter; length-16 GPU benchmark cannot run");
  }

  async function measure(backend, assignmentForRun) {
    return page.evaluate(({ assignment, backend, intensity, progressIntervalMs, batchSize, timeoutMs }) => new Promise((resolve, reject) => {
      const worker = new Worker(new URL("/evaluator-worker.js", location.href), { type: "module" });
      const started = performance.now();
      const progressMessages = [];
      const timeout = setTimeout(() => {
        worker.terminate();
        reject(new Error(`${backend} length-16 benchmark timed out`));
      }, timeoutMs);
      worker.onmessage = ({ data }) => {
        if (data.type === "solve-progress") {
          window.__length16BenchmarkProgress = data;
          progressMessages.push(data);
        } else if (data.type === "solve-result") {
          clearTimeout(timeout);
          const elapsedSeconds = (performance.now() - started) / 1000;
          worker.terminate();
          // Keep large winner-ID lists inside the browser. Playwright only
          // needs aggregate metrics; serializing millions of winner objects
          // back through the DevTools protocol can exhaust the browser.
          const result = data.result ?? {};
          const winnerCountsByLength = Object.fromEntries(Object.entries(result.winnersByLength ?? {})
            .map(([length, bucket]) => [length, bucket.winners.length]));
          const winnersByLength = Object.fromEntries(Object.entries(result.winnersByLength ?? {})
            .map(([length, bucket]) => [length, { bestScore: bucket.bestScore,
              winnerIds: bucket.winners.map(winner => winner.id) }]));
          resolve({ ...data, result: { outcomes: result.outcomes, winnerCountsByLength, winnersByLength }, elapsedSeconds, progressMessages });
        } else if (data.type === "error") {
          clearTimeout(timeout);
          worker.terminate();
          reject(new Error(data.message));
        } else if (data.type === "solve-cancelled" || data.type === "solve-time-expired") {
          clearTimeout(timeout);
          worker.terminate();
          reject(new Error(data.type));
        }
      };
      worker.onerror = event => {
        clearTimeout(timeout);
        worker.terminate();
        reject(new Error(event.message));
      };
      worker.postMessage({ type: "solve-unit", assignment, backend, intensity, progressIntervalMs, gpuBatchSize: batchSize,
        remainingMs: null, deadlineEpochMs: null });
    }), { assignment: assignmentForRun, backend, intensity, progressIntervalMs, batchSize, timeoutMs });
  }

  const runs = [];
  progressTimer = setInterval(async () => {
    const progress = await page.evaluate(() => window.__length16BenchmarkProgress ?? null).catch(() => null);
    if (progress) console.log(JSON.stringify({ type: "progress", progress }));
  }, 30_000);
  for (let index = 0; index < repeats; ++index) runs.push(await measure(backend, assignment));
  clearInterval(progressTimer);
  const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const searchRates = runs.map(run => run.benchmarkCandidatesPerSecond ?? Math.round(count / run.elapsedSeconds));
  const searchTimes = runs.map(run => run.benchmarkElapsedSeconds ?? run.elapsedSeconds);
  const endToEndTimes = runs.map(run => run.elapsedSeconds);
  const lastResult = runs.at(-1).result;
  const reportedWinners = Object.values(lastResult.winnerCountsByLength ?? {})
    .reduce((total, winnerCount) => total + winnerCount, 0);
  const searchElapsedSeconds = median(searchTimes);
  const endToEndElapsedSeconds = median(endToEndTimes);
  const heartbeatMessages = runs.at(-1).progressMessages.filter(message => message.heartbeat).length;
  console.log(JSON.stringify({
    schema: "4917-length16-assigned-benchmark-v3",
    prefix: prefix.toLowerCase(),
    assignmentShape: { programLengthNibbles: 16, assignedPrefixNibbles: prefix.length, searchedSuffixNibbles: suffixNibbles,
      suffixCandidates: suffixCandidateCount.toString(), sampledCandidates: count,
      sampledFraction: count / Number(suffixCandidateCount) },
    interval: { startId: prefixStart.toString(), endId: (prefixStart + BigInt(count)).toString() },
    candidates: count,
    repeats,
    progressIntervalMs,
    batchSize,
    intensity,
    backend,
    measurement: {
      medianEndToEndElapsedSeconds: Number(endToEndElapsedSeconds.toFixed(6)),
      medianEndToEndCandidatesPerSecond: Math.round(count / endToEndElapsedSeconds),
      medianSearchElapsedSeconds: Number(searchElapsedSeconds.toFixed(6)),
      medianSearchCandidatesPerSecond: median(searchRates),
      searchRateRange: { min: Math.min(...searchRates), max: Math.max(...searchRates) },
      endToEndElapsedRangeSeconds: { min: Number(Math.min(...endToEndTimes).toFixed(6)), max: Number(Math.max(...endToEndTimes).toFixed(6)) },
      cpuFallbackCandidates: runs.at(-1).gpuFallbackCandidates ?? 0,
      gpuCandidates: runs.at(-1).gpuCandidates ?? 0,
      phaseMilliseconds: backend === "gpu" ? {
        firstPass: runs.at(-1).gpuFirstPassMs,
        secondPass: runs.at(-1).gpuSecondPassMs,
        summaryMerge: runs.at(-1).gpuSummaryMs,
        compaction: runs.at(-1).gpuCompactionMs,
        exactWasmFallback: runs.at(-1).wasmFallbackMs,
      } : null,
      heartbeatMessages,
      progressMessages: runs.at(-1).progressMessages.length,
      outcomes: lastResult.outcomes,
      reportedWinners,
      winnersByLength: lastResult.winnersByLength,
    },
    correctnessCoveredBySeparateAssignedBackendParityTests: true,
    endToEndIncludesWorkerStartup: true,
    endToEndIncludesWasmInitialization: false,
    endToEndIncludesGpuShaderCompilation: backend === "gpu",
  }));
} finally {
  if (progressTimer !== undefined) clearInterval(progressTimer);
  await browser?.close();
  server.kill("SIGTERM");
}
