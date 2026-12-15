import assert from "node:assert/strict";
import test from "node:test";
import { runDeviceDetection, runSpeedTest } from "./device-detection-controller.js";

class ResultWorker {
  constructor(url) { this.url = url; this.terminated = false; }
  postMessage(message) {
    const { backend } = message;
    if (message.type === "solve-unit") {
      setImmediate(() => this.onmessage?.({ data: { type: "solve-result", backendUsed: "webgpu",
        benchmarkCandidatesPerSecond: 1000, benchmarkElapsedSeconds: 2, benchmarkCandidateCount: 2000 } }));
      return;
    }
    setImmediate(() => this.onmessage?.({ data: { type: "search-result", result: {
      backend: backend === "cpu" ? "wasm-cpu-packed-aggregate" : "webgpu",
      candidateIdsPerSecond: backend === "cpu" ? 100 : 1000,
      elapsedSeconds: 2, candidateIdsVisited: backend === "cpu" ? 200 : 2000,
    } } }));
  }
  terminate() { this.terminated = true; }
}

test("device check reports evaluator availability without returning speed measurements", async () => {
  const requests = [];
  class TrackedWorker extends ResultWorker {
    postMessage(message) { requests.push(message); super.postMessage(message); }
  }
  const result = await runDeviceDetection({ WorkerImpl: TrackedWorker });
  assert.deepEqual(result.cpu, { available: true });
  assert.deepEqual(result.gpu, { available: true });
  assert.equal("rate" in result.cpu, false);
  assert.deepEqual(requests.map(request => request.backend), ["cpu", "gpu"]);
  assert.deepEqual(requests.map(request => request.assignment?.length ?? request.length), [4, 16]);
});

test("device detection cancellation terminates its active worker", async () => {
  const workers = [];
  class PendingWorker {
    constructor() { workers.push(this); }
    postMessage() {}
    terminate() { this.terminated = true; }
  }
  const abort = new AbortController();
  const pending = runDeviceDetection({ WorkerImpl: PendingWorker, signal: abort.signal });
  abort.abort();
  await assert.rejects(pending, error => error.name === "AbortError");
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, true);
});

test("device check summarizes unavailable WebGPU with a compact diagnostic", async () => {
  class GpuUnavailableWorker extends ResultWorker {
    postMessage({ backend }) {
      if (backend === "cpu") return super.postMessage({ backend });
      setImmediate(() => this.onmessage?.({ data: { type: "error", message: "Error: WebGPU unavailable in this worker\n    at searchRangeGpu (http://localhost:5174/evaluator-worker.js:123:35)" } }));
    }
  }
  const result = await runDeviceDetection({ WorkerImpl: GpuUnavailableWorker, secureContext: true });
  assert.equal(result.cpu.available, true);
  assert.equal(result.gpu.available, false);
  assert.equal(result.gpu.reason, "WebGPU isn’t available in this browser’s compute worker.");
  assert.match(result.gpu.diagnostic, /^5031384501[0-9A-F]+$/);
  assert.equal(result.gpu.diagnostic.includes("evaluator-worker.js"), false);
});

test("an insecure page explains HTTPS is required for WebGPU", async () => {
  class HttpPageWorker extends ResultWorker {
    postMessage({ backend }) {
      if (backend === "cpu") return super.postMessage({ backend });
      setImmediate(() => this.onmessage?.({ data: { type: "error", message: "Error: WebGPU unavailable in this worker" } }));
    }
  }
  const result = await runDeviceDetection({ WorkerImpl: HttpPageWorker, secureContext: false });
  assert.equal(result.cpu.available, true);
  assert.match(result.gpu.reason, /insecure HTTP connection.*requires HTTPS/);
  const decoded = Buffer.from(result.gpu.diagnostic.slice(14), "hex").toString("utf8");
  assert.match(decoded, /INSECURE_CONTEXT/);
});

test("speed test measures WebGPU before CPU separately for the requested duration", async () => {
  const searches = [];
  const liveHistories = { cpu: [], webgpu: [] };
  class SpeedWorker extends ResultWorker {
    postMessage(message) {
      searches.push(message);
      const rate = message.backend === "cpu" ? 1000 : 900;
      if (message.type === "solve-unit") {
        setImmediate(() => this.onmessage?.({ data: { type: "solve-result", backendUsed: "webgpu",
          benchmarkCandidatesPerSecond: rate, benchmarkElapsedSeconds: 2, benchmarkCandidateCount: rate * 2 } }));
        return;
      }
      setImmediate(() => this.onmessage?.({ data: { type: "search-result", result: {
        backend: message.backend, candidateIdsPerSecond: rate,
        elapsedSeconds: 2, candidateIdsVisited: rate * 2,
      } } }));
    }
  }
  const result = await runSpeedTest({ WorkerImpl: SpeedWorker, durationSeconds: 3, cpuWorkerSetting: "1",
    onProgress: progress => liveHistories[progress.backend].push(progress.history) });
  assert.deepEqual([...new Set(searches.map(search => search.backend))], ["gpu", "cpu"]);
  assert.ok(searches.filter(search => search.length === 6).length > 0);
  assert.ok(searches.some(search => search.backend === "cpu" && search.length === 7));
  assert.ok(searches.some(search => search.backend === "gpu" && search.assignment?.length === 16));
  assert.ok(searches.some(search => search.length === 1));
  assert.equal(result.cpu.elapsedSeconds, 3);
  assert.equal(result.gpu.elapsedSeconds, 3);
  assert.equal(result.cpu.rate, 1000);
  assert.equal(result.gpu.rate, 900);
  assert.equal(result.recommendedBackend, "cpu");
  assert.equal(result.cpu.length, 7);
  assert.equal(result.gpu.length, 16);
  for (const backend of ["cpu", "gpu"]) {
    const history = result[backend].history;
    assert.equal(history.length, 30, "three seconds produces thirty fixed 100 ms samples");
    assert.deepEqual(history.map(point => point.elapsedSeconds),
      Array.from({ length: 30 }, (_, index) => Number(((index + 1) * 0.1).toFixed(2))));
  }
  for (const backend of ["cpu", "webgpu"]) {
    const snapshots = liveHistories[backend];
    assert.ok(snapshots.length > 1, "the graph is emitted during the run, including after search restarts");
    for (let index = 1; index < snapshots.length; index++) {
      assert.ok(snapshots[index].length >= snapshots[index - 1].length,
        "the live graph buffer never loses earlier samples");
      assert.deepEqual(snapshots[index].slice(0, snapshots[index - 1].length), snapshots[index - 1]);
    }
  }
});

test("speed test preserves progress when a timed CPU or WebGPU range cannot finish", async () => {
  class TimedWorker {
    constructor(url) { this.url = url; this.timers = new Set(); }
    postMessage(message) {
      if (this.url === "/prefix-replay-worker.js") {
        const blockSize = 1n << BigInt(4 * message.block.freeSuffixNibbles);
        const timer = setTimeout(() => this.onmessage?.({ data: { taskId: message.taskId,
          partial: { chunkInterval: message.block.interval, result: { outcomes: {
            halted: "0", cycled: "0", pruned: blockSize.toString(), errors: "0",
          } } } } }), 25);
        this.timers.add(timer);
        return;
      }
      if (message.type === "solve-unit") {
        let completed = 0;
        const timer = setInterval(() => {
          completed += 10_000;
          this.onmessage?.({ data: { type: "solve-progress", completed: String(completed),
            total: "68719476736", backend: "webgpu" } });
        }, 20);
        this.timers.add(timer);
        return;
      }
      if (message.length === 1) {
        const timer = setTimeout(() => this.onmessage?.({ data: { type: "search-result", result: {
          backend: "wasm-cpu-packed-aggregate", elapsedSeconds: 0.02, candidateIdsVisited: 100,
        } } }), 5);
        this.timers.add(timer);
        return;
      }
      const startedAt = performance.now();
      let processed = 0;
      const timer = setInterval(() => {
        processed += 10_000;
        const elapsedSeconds = (performance.now() - startedAt) / 1000;
        this.onmessage?.({ data: { type: "search-progress", backend: "wasm-cpu-packed-aggregate",
          elapsedSeconds, processed, total: 251_658_240, rate: Math.round(processed / elapsedSeconds) } });
      }, 20);
      this.timers.add(timer);
    }
    terminate() { for (const timer of this.timers) { clearInterval(timer); clearTimeout(timer); } }
  }

  const result = await runSpeedTest({ WorkerImpl: TimedWorker, durationSeconds: 1,
    cpuWorkerSetting: "1", hardwareConcurrency: 1 });
  assert.ok(result.gpu.rate > 0, "WebGPU progress before the time cap is a measured sample");
  assert.ok(result.cpu.rate > 0, "CPU progress before the time cap is a measured sample");
  assert.ok(result.prefixReplaySingle.rate > 0);
  assert.equal(result.gpu.reason, undefined);
  assert.equal(result.cpu.reason, undefined);
});

test("speed test recommends the fastest measured evaluator, including multicore CPU", async () => {
  const requests = [];
  class MulticoreWorker {
    postMessage(message) {
      requests.push(message);
      const multicore = message.range !== undefined;
      const rate = message.backend === "gpu" ? 500 : multicore ? 2000 : 1000;
      if (message.type === "solve-unit") {
        setImmediate(() => this.onmessage?.({ data: { type: "solve-result", backendUsed: "webgpu",
          benchmarkCandidatesPerSecond: rate, benchmarkElapsedSeconds: 1, benchmarkCandidateCount: rate } }));
        return;
      }
      setImmediate(() => this.onmessage?.({ data: { type: "search-result", result: {
        backend: message.backend === "gpu" ? "webgpu" : "wasm-cpu-packed-aggregate",
        candidateIdsPerSecond: rate, elapsedSeconds: 1, candidateIdsVisited: rate,
      } } }));
    }
    terminate() {}
  }
  const result = await runSpeedTest({ WorkerImpl: MulticoreWorker, durationSeconds: 2,
    cpuWorkerSetting: "2", hardwareConcurrency: 8 });
  const multiRequests = requests.filter(request => request.backend === "cpu" && request.range && request.length >= 6);
  assert.ok(multiRequests.length >= 4, "multicore search is used for both warm-up and measured lengths");
  for (let index = 0; index < multiRequests.length; index += 2) {
    const pair = multiRequests.slice(index, index + 2);
    if (pair.length < 2 || pair[0].length !== pair[1].length) continue;
    assert.equal(pair[0].range.endId, pair[1].range.startId, "worker ranges are adjacent and nonoverlapping");
  }
  assert.equal(result.cpuWorkers, 2);
  assert.equal(result.cpu.rate, 1000);
  assert.equal(result.cpuMulticore.rate, 4000);
  assert.equal(result.gpu.rate, 500);
  assert.equal(result.fastestCpuBackend, "cpu-multicore");
  assert.equal(result.recommendedBackend, "cpu");
  assert.equal(result.fastestBackend, "cpu");
});

test("speed test escalates CPU quick ranges through length eight and measures the assigned GPU path", async () => {
  const searches = [];
  class FastRangeWorker {
    postMessage(message) {
      searches.push(message);
      if (message.type === "solve-unit") {
        setImmediate(() => this.onmessage?.({ data: { type: "solve-result", backendUsed: "webgpu",
          benchmarkCandidatesPerSecond: 1000, benchmarkElapsedSeconds: 1, benchmarkCandidateCount: 1000 } }));
        return;
      }
      setImmediate(() => this.onmessage?.({ data: { type: "search-result", result: {
        backend: message.backend, candidateIdsPerSecond: 1000,
        elapsedSeconds: 1, candidateIdsVisited: 1000,
      } } }));
    }
    terminate() {}
  }
  const result = await runSpeedTest({ WorkerImpl: FastRangeWorker, durationSeconds: 3, cpuWorkerSetting: "1" });
  assert.deepEqual(searches.filter(item => item.backend === "cpu").map(item => item.length), [1, 6, 7, 8]);
  assert.deepEqual(searches.filter(item => item.backend === "gpu").map(item => item.assignment?.length), [16, 16, 16, 16]);
  assert.equal(result.cpu.length, 8);
  assert.equal(result.gpu.length, 16);
});

test("speed test continues to WebGPU after CPU fails and recommends the only available evaluator", async () => {
  const requested = [];
  class CpuUnavailableWorker extends ResultWorker {
    postMessage({ backend, ...message }) {
      requested.push(backend);
      if (backend === "cpu") {
        setImmediate(() => this.onmessage?.({ data: { type: "error", message: "WASM failed to initialize" } }));
        return;
      }
      super.postMessage({ backend, ...message });
    }
  }
  const result = await runSpeedTest({ WorkerImpl: CpuUnavailableWorker, durationSeconds: 2, cpuWorkerSetting: "1" });
  assert.deepEqual(requested.slice(0, 2), ["gpu", "cpu"]);
  assert.equal(result.cpu.rate, undefined);
  assert.equal(result.gpu.rate, 1000);
  assert.equal(result.recommendedBackend, "gpu");
});

test("speed test continues to WebGPU and recommends CPU when GPU is unavailable", async () => {
  class GpuUnavailableWorker extends ResultWorker {
    postMessage({ backend }) {
      if (backend === "gpu") {
        setImmediate(() => this.onmessage?.({ data: { type: "error", message: "WebGPU unavailable in this worker" } }));
        return;
      }
      super.postMessage({ backend });
    }
  }
  const result = await runSpeedTest({ WorkerImpl: GpuUnavailableWorker, durationSeconds: 2, secureContext: true, cpuWorkerSetting: "1" });
  assert.equal(result.cpu.rate, 100);
  assert.equal(result.gpu.rate, undefined);
  assert.equal(result.gpu.reason, "WebGPU isn’t available in this browser’s compute worker.");
  assert.equal(result.recommendedBackend, "cpu");
});

test("speed test handles the exact 30-second production configuration", async () => {
  const requests = [];
  class ThirtySecondWorker {
    postMessage(message) {
      requests.push(message.backend);
      if (message.type === "solve-unit") {
        const elapsedSeconds = message.warmup ? 1 : 30;
        setImmediate(() => this.onmessage?.({ data: { type: "solve-result", backendUsed: "webgpu",
          benchmarkCandidatesPerSecond: 100, benchmarkElapsedSeconds: elapsedSeconds,
          benchmarkCandidateCount: elapsedSeconds * 100 } }));
        return;
      }
      setImmediate(() => this.onmessage?.({ data: { type: "search-result", result: {
        backend: message.backend, candidateIdsPerSecond: 100, elapsedSeconds: message.length === 1 ? 1 : 30,
        candidateIdsVisited: message.length === 1 ? 100 : 3000,
      } } }));
    }
    terminate() {}
  }
  const result = await runSpeedTest({ WorkerImpl: ThirtySecondWorker, cpuWorkerSetting: "1" });
  assert.deepEqual(requests, ["gpu", "gpu", "cpu", "cpu"]);
  assert.equal(result.cpu.elapsedSeconds, 30);
  assert.equal(result.gpu.elapsedSeconds, 30);
});

test("speed test progress interrupts a long sample at the per-backend duration", async () => {
  const requests = [];
  class LongRunningWorker {
    postMessage(message) {
      const { backend, length } = message;
      requests.push(backend);
      if (message.type === "solve-unit") {
        if (message.warmup) {
          setImmediate(() => this.onmessage?.({ data: { type: "solve-result", backendUsed: "webgpu",
            benchmarkCandidatesPerSecond: 1, benchmarkElapsedSeconds: 1, benchmarkCandidateCount: 1 } }));
        } else {
          setImmediate(() => this.onmessage?.({ data: { type: "solve-progress", backend: "webgpu", completed: "1500",
            total: "100000", elapsedSeconds: 1.5, rate: 1000 } }));
          setTimeout(() => this.onmessage?.({ data: { type: "solve-progress", backend: "webgpu", completed: "3000",
            total: "100000", elapsedSeconds: 3, rate: 1000 } }), 1);
        }
        return;
      }
      setImmediate(() => this.onmessage?.({ data: length === 1 ? { type: "search-result", result: {
        backend, candidateIdsPerSecond: 1, elapsedSeconds: 1, candidateIdsVisited: 1,
      } } : { type: "search-progress", backend, elapsedSeconds: 1.5, processed: 1500, rate: 1000 } }));
      if (length !== 1) setTimeout(() => this.onmessage?.({ data: {
        type: "search-progress", backend, elapsedSeconds: 3, processed: 3000, rate: 1000,
      } }), 1);
    }
    terminate() {}
  }
  const result = await runSpeedTest({ WorkerImpl: LongRunningWorker, durationSeconds: 3, cpuWorkerSetting: "1" });
  assert.deepEqual(requests, ["gpu", "gpu", "cpu", "cpu"]);
  assert.equal(result.cpu.elapsedSeconds, 3);
  assert.equal(result.gpu.elapsedSeconds, 3);
  assert.equal(result.cpu.rate, 1000);
  for (const backendResult of [result.cpu, result.gpu]) {
    assert.equal(backendResult.history.length, 30);
    assert.ok(backendResult.history.every((point, index) =>
      point.elapsedSeconds === Number(((index + 1) * 0.1).toFixed(2)) && point.candidatesPerSecond === 1000));
  }
});

test("speed-test graph keeps the full timeline and smooths interval throughput", async () => {
  class NoisyLongRunWorker {
    postMessage(message) {
      const { backend, length } = message;
      if (message.type === "solve-unit") {
        if (message.warmup) {
          setImmediate(() => this.onmessage?.({ data: { type: "solve-result", backendUsed: "webgpu",
            benchmarkCandidatesPerSecond: 1, benchmarkElapsedSeconds: 1, benchmarkCandidateCount: 1 } }));
        } else {
          setImmediate(() => {
            for (let index = 1; index <= 400; index++) {
              const elapsedSeconds = index * 0.075;
              this.onmessage?.({ data: { type: "solve-progress", backend: "webgpu", completed: String(index * 75_000),
                total: "50000000", elapsedSeconds, rate: index === 1 ? 100_000_000 : 1_000_000 } });
            }
          });
        }
        return;
      }
      if (length === 1) {
        setImmediate(() => this.onmessage?.({ data: { type: "search-result", result: {
          backend, candidateIdsPerSecond: 1, elapsedSeconds: 1, candidateIdsVisited: 1,
        } } }));
        return;
      }
      setImmediate(() => {
        for (let index = 1; index <= 400; index++) {
          const elapsedSeconds = index * 0.075;
          this.onmessage?.({ data: { type: "search-progress", backend, elapsedSeconds,
            processed: index * 75_000, rate: index === 1 ? 100_000_000 : 1_000_000 } });
        }
      });
    }
    terminate() {}
  }
  const result = await runSpeedTest({ WorkerImpl: NoisyLongRunWorker, durationSeconds: 30, cpuWorkerSetting: "1" });
  for (const backendResult of [result.cpu, result.gpu]) {
    assert.equal(backendResult.history.length, 300);
    assert.equal(backendResult.history[0].elapsedSeconds, 0.1, "the graph starts at the first fixed interval");
    assert.equal(backendResult.history.at(-1).elapsedSeconds, 30);
    assert.ok(backendResult.history.every(point => point.candidatesPerSecond === 1_000_000),
      "the first-sample spike is excluded and remaining rate samples are stable");
    assert.ok(backendResult.history.every((point, index, history) => index === 0 ||
      Math.abs(point.elapsedSeconds - history[index - 1].elapsedSeconds - 0.1) < 1e-9),
    "the graph buffer retains every 100 ms sample with no rolling downsampling");
  }
});
