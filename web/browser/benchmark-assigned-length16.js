import { spawn } from "node:child_process";
import { chromium } from "@playwright/test";

const countValue = process.argv.find(argument => argument.startsWith("--count="))?.split("=", 2)[1] ?? "65536";
const prefix = process.argv.find(argument => argument.startsWith("--prefix="))?.split("=", 2)[1] ?? "18ae41f";
const intensity = process.argv.find(argument => argument.startsWith("--intensity="))?.split("=", 2)[1] ?? "high";
const count = Number(countValue);
if (!Number.isSafeInteger(count) || count < 1 || count > 0x1_0000_0000)
  throw new RangeError("--count must be an integer from 1 through 4294967296");
if (!/^[0-9a-fA-F]{7}$/.test(prefix)) throw new RangeError("--prefix must contain exactly seven hexadecimal nibbles");
if (!["low", "balanced", "high"].includes(intensity)) throw new RangeError("--intensity must be low, balanced, or high");
if (BigInt(count) > (1n << 36n)) throw new RangeError("--count cannot exceed one nine-nibble prefix range");

const prefixId = BigInt(`0x${prefix}`);
const startId = prefixId << 36n;
const endId = startId + BigInt(count);
const assignment = {
  protocolVersion: 3,
  kind: "assigned-interval",
  jobId: "length-16-benchmark",
  campaignId: "length-16-benchmark",
  runId: "length-16-benchmark",
  length: 16,
  interval: { startId: startId.toString(), endId: endId.toString() },
  lease: { generation: "1" },
  evaluator: { semanticsRevision: "4917-machine-v1", buildId: "length-16-benchmark" },
};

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

  async function measure(backend) {
    return page.evaluate(({ assignment, backend, intensity }) => new Promise((resolve, reject) => {
      const worker = new Worker(new URL("/evaluator-worker.js", location.href), { type: "module" });
      const started = performance.now();
      const timeout = setTimeout(() => {
        worker.terminate();
        reject(new Error(`${backend} length-16 benchmark timed out`));
      }, 300_000);
      worker.onmessage = ({ data }) => {
        if (data.type === "solve-progress") {
          window.__length16BenchmarkProgress = data;
        } else if (data.type === "solve-result") {
          clearTimeout(timeout);
          const elapsedSeconds = (performance.now() - started) / 1000;
          worker.terminate();
          resolve({ ...data, elapsedSeconds });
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
      worker.postMessage({ type: "solve-unit", assignment, backend, intensity,
        remainingMs: null, deadlineEpochMs: null });
    }), { assignment, backend, intensity });
  }

  const cpu = await measure("cpu");
  const gpu = await measure("gpu");
  const resultsMatch = JSON.stringify(cpu.result) === JSON.stringify(gpu.result);
  if (!resultsMatch) throw new Error("CPU and WebGPU length-16 benchmark summaries differ");
  const candidatesPerSecond = Math.round(Number(count) / gpu.elapsedSeconds);
  const cpuCandidatesPerSecond = Math.round(Number(count) / cpu.elapsedSeconds);
  console.log(JSON.stringify({
    schema: "4917-webgpu-length16-benchmark-v1",
    prefix: prefix.toLowerCase(),
    interval: { startId: startId.toString(), endId: endId.toString() },
    candidates: count,
    batchSize: 8192,
    intensity,
    gpu: {
      elapsedSeconds: Number(gpu.elapsedSeconds.toFixed(6)),
      candidatesPerSecond,
      cpuFallbackCandidates: gpu.gpuFallbackCandidates,
      gpuCandidates: gpu.gpuCandidates,
    },
    cpu: { elapsedSeconds: Number(cpu.elapsedSeconds.toFixed(6)), candidatesPerSecond: cpuCandidatesPerSecond },
    speedup: Number((cpu.elapsedSeconds / gpu.elapsedSeconds).toFixed(3)),
    exactResultsMatch: resultsMatch,
    includesWorkerStartupShaderCompilationAndWasmInitialization: true,
  }));
} finally {
  await browser?.close();
  server.kill("SIGTERM");
}
