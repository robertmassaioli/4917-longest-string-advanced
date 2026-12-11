import { spawn } from "node:child_process";
import { chromium } from "@playwright/test";

const countValue = process.argv.find(argument => argument.startsWith("--count="))?.split("=", 2)[1] ?? "65536";
const prefix = process.argv.find(argument => argument.startsWith("--prefix="))?.split("=", 2)[1] ?? "deadbee";
const intensity = process.argv.find(argument => argument.startsWith("--intensity="))?.split("=", 2)[1] ?? "high";
const cpuCountValue = process.argv.find(argument => argument.startsWith("--cpu-count="))?.split("=", 2)[1] ?? countValue;
const repeatsValue = process.argv.find(argument => argument.startsWith("--repeats="))?.split("=", 2)[1] ?? "3";
const progressIntervalValue = process.argv.find(argument => argument.startsWith("--progress-interval-ms="))?.split("=", 2)[1] ?? "10000";
const batchSizeValue = process.argv.find(argument => argument.startsWith("--batch-size="))?.split("=", 2)[1] ?? "65536";
const count = Number(countValue);
const cpuCount = Number(cpuCountValue);
const repeats = Number(repeatsValue);
const progressIntervalMs = Number(progressIntervalValue);
const batchSize = Number(batchSizeValue);
if (!Number.isSafeInteger(count) || count < 1 || BigInt(count) > (1n << 36n))
  throw new RangeError("--count must be an integer from 1 through the full nine-nibble range (68719476736)");
if (!Number.isSafeInteger(cpuCount) || cpuCount < 1 || cpuCount > count)
  throw new RangeError("--cpu-count must be an integer from 1 through --count");
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10)
  throw new RangeError("--repeats must be an integer from 1 through 10");
if (!Number.isInteger(progressIntervalMs) || progressIntervalMs < 10 || progressIntervalMs > 60_000)
  throw new RangeError("--progress-interval-ms must be an integer from 10 through 60000");
if (!Number.isInteger(batchSize) || batchSize < 1024 || batchSize > 65_536)
  throw new RangeError("--batch-size must be an integer from 1024 through 65536");
if (!/^[0-9a-fA-F]{7}$/.test(prefix)) throw new RangeError("--prefix must contain exactly seven hexadecimal nibbles");
if (!["low", "balanced", "high"].includes(intensity)) throw new RangeError("--intensity must be low, balanced, or high");

const prefixId = BigInt(`0x${prefix}`);
const prefixStart = prefixId << 36n;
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
const cpuAssignment = makeAssignment(cpuCount);

const server = spawn("python3", ["-m", "http.server", "8137", "--bind", "127.0.0.1"], {
  cwd: new URL(".", import.meta.url),
  stdio: "ignore",
});
let browser;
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
  const adapterAvailable = await page.evaluate(async () => Boolean(await navigator.gpu?.requestAdapter()));
  if (!adapterAvailable) throw new Error("Chromium did not expose a WebGPU adapter; length-16 GPU benchmark cannot run");

  async function measure(backend, assignmentForRun) {
    return page.evaluate(({ assignment, backend, intensity, progressIntervalMs, batchSize }) => new Promise((resolve, reject) => {
      const worker = new Worker(new URL("/evaluator-worker.js", location.href), { type: "module" });
      const started = performance.now();
      const progressMessages = [];
      const timeout = setTimeout(() => {
        worker.terminate();
        reject(new Error(`${backend} length-16 benchmark timed out`));
      }, 300_000);
      worker.onmessage = ({ data }) => {
        if (data.type === "solve-progress") {
          window.__length16BenchmarkProgress = data;
          progressMessages.push(data);
        } else if (data.type === "solve-result") {
          clearTimeout(timeout);
          const elapsedSeconds = (performance.now() - started) / 1000;
          worker.terminate();
          resolve({ ...data, elapsedSeconds, progressMessages });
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
    }), { assignment: assignmentForRun, backend, intensity, progressIntervalMs, batchSize });
  }

  const cpu = await measure("cpu", cpuAssignment);
  const parityGpu = cpuCount === count ? null : await measure("gpu", cpuAssignment);
  const gpuRuns = [];
  for (let index = 0; index < repeats; ++index) gpuRuns.push(await measure("gpu", assignment));
  const parityRun = parityGpu ?? gpuRuns[0];
  const resultsMatch = JSON.stringify(cpu.result) === JSON.stringify(parityRun.result);
  if (!resultsMatch) throw new Error("CPU and WebGPU length-16 summaries differ for the parity interval");
  if (cpuCount === count && gpuRuns.some(run => JSON.stringify(cpu.result) !== JSON.stringify(run.result)))
    throw new Error("Repeated WebGPU length-16 results were inconsistent");
  const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const searchRates = gpuRuns.map(run => run.benchmarkCandidatesPerSecond);
  const searchTimes = gpuRuns.map(run => run.benchmarkElapsedSeconds);
  const endToEndTimes = gpuRuns.map(run => run.elapsedSeconds);
  const lastGpuResult = gpuRuns.at(-1).result;
  const reportedWinners = Object.values(lastGpuResult.winnersByLength ?? {})
    .reduce((total, bucket) => total + bucket.winners.length, 0);
  const accountedCandidates = Object.values(lastGpuResult.outcomes ?? {})
    .reduce((total, candidateCount) => total + BigInt(candidateCount), 0n);
  if (accountedCandidates !== BigInt(count))
    throw new Error(`WebGPU accounted for ${accountedCandidates} of ${count} assigned candidates`);
  const searchElapsedSeconds = median(searchTimes);
  const endToEndElapsedSeconds = median(endToEndTimes);
  const cpuCandidatesPerSecond = Math.round(cpuCount / cpu.elapsedSeconds);
  const heartbeatMessages = gpuRuns.at(-1).progressMessages.filter(message => message.heartbeat).length;
  if (searchElapsedSeconds >= progressIntervalMs / 1000 && heartbeatMessages === 0)
    throw new Error("WebGPU search exceeded its progress interval without sending a heartbeat");
  console.log(JSON.stringify({
    schema: "4917-webgpu-length16-benchmark-v1",
    prefix: prefix.toLowerCase(),
    assignmentShape: { programLengthNibbles: 16, assignedPrefixNibbles: 7, searchedSuffixNibbles: 9,
      suffixCandidates: (1n << 36n).toString(), sampledCandidates: count,
      sampledFraction: count / Number(1n << 36n) },
    interval: { startId: prefixStart.toString(), endId: (prefixStart + BigInt(count)).toString() },
    candidates: count,
    cpuComparisonCandidates: cpuCount,
    repeats,
    progressIntervalMs,
    batchSize,
    intensity,
    gpu: {
      medianEndToEndElapsedSeconds: Number(endToEndElapsedSeconds.toFixed(6)),
      medianEndToEndCandidatesPerSecond: Math.round(count / endToEndElapsedSeconds),
      medianSearchElapsedSeconds: Number(searchElapsedSeconds.toFixed(6)),
      medianSearchCandidatesPerSecond: median(searchRates),
      searchRateRange: { min: Math.min(...searchRates), max: Math.max(...searchRates) },
      endToEndElapsedRangeSeconds: { min: Number(Math.min(...endToEndTimes).toFixed(6)), max: Number(Math.max(...endToEndTimes).toFixed(6)) },
      cpuFallbackCandidates: gpuRuns.at(-1).gpuFallbackCandidates,
      gpuCandidates: gpuRuns.at(-1).gpuCandidates,
      heartbeatMessages,
      progressMessages: gpuRuns.at(-1).progressMessages.length,
      outcomes: lastGpuResult.outcomes,
      reportedWinners,
    },
    cpu: { elapsedSeconds: Number(cpu.elapsedSeconds.toFixed(6)), candidatesPerSecond: cpuCandidatesPerSecond },
    parityGpuElapsedSeconds: parityGpu ? Number(parityGpu.elapsedSeconds.toFixed(6)) : null,
    endToEndSpeedup: Number((count / endToEndElapsedSeconds / cpuCandidatesPerSecond).toFixed(3)),
    searchSpeedup: Number((median(searchRates) / cpuCandidatesPerSecond).toFixed(3)),
    exactResultsMatch: resultsMatch,
    endToEndIncludesWorkerStartupShaderCompilationAndWasmInitialization: true,
  }));
} finally {
  await browser?.close();
  server.kill("SIGTERM");
}
