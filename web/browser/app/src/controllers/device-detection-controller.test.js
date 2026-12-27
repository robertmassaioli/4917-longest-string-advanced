import assert from "node:assert/strict";
import test from "node:test";
import { createBenchmarkClock } from "./benchmark-clock-test-support.js";
import { runDeviceDetection, runSpeedTest, SPEED_TEST_PLACES, SPEED_TEST_PLACE_SIZE } from "./device-detection-controller.js";

const reply = (worker, data) => setImmediate(() => worker.onmessage?.({ data }));
/** A finished range. Only the real GPU path reports these benchmark fields. */
const finished = (rate, seconds) => ({ type: "solve-result",
  benchmarkElapsedSeconds: seconds, benchmarkCandidateCount: rate * seconds });
const progressed = (rate, seconds) => ({ type: "solve-progress",
  completed: String(rate * seconds), total: "68719476736", elapsedSeconds: seconds });
const rangeOf = message => [BigInt(message.assignment.interval.startId), BigInt(message.assignment.interval.endId)];
const RANGE_SIZE = 1n << 36n;
const ONE_PLACE = [0xdcfffd9n << 36n];

/**
 * Workers that report every 0.2 seconds, almost together, as real CPU workers do.
 * `rateOf(message)` is each worker's true speed. The clock only moves with them.
 */
function simulateWorkers(t, rateOf, { startSeconds = 0 } = {}) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const active = new Set();
  const requests = [];
  let running = false;
  const tick = () => {
    now += 200;
    for (const worker of [...active]) {
      now += 0.01;
      const seconds = (now - worker.startedAt) / 1000 - startSeconds;
      if (seconds > 0) worker.onmessage?.({ data: { type: "solve-progress", completed: String(Math.round(worker.rate * seconds)) } });
    }
    running = active.size > 0;
    if (running) setImmediate(tick);
  };
  class SimulatedWorker {
    postMessage(message) {
      requests.push({ ...message, at: now });
      this.startedAt = now;
      this.rate = rateOf(message);
      active.add(this);
      if (!running) { running = true; setImmediate(tick); }
    }
    terminate() { active.delete(this); }
  }
  return { SimulatedWorker, requests };
}
const near = (actual, expected, tolerance, message) =>
  assert.ok(Math.abs(actual / expected - 1) <= tolerance, `${message ?? "rate"}: got ${actual}, expected about ${expected}`);

class ResultWorker {
  constructor(url) { this.url = url; this.terminated = false; }
  postMessage({ backend }) { reply(this, finished(backend === "cpu" ? 100 : 1000, 2)); }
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
  assert.deepEqual(requests.map(request => request.assignment.length), [16, 16]);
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

test("speed test measures WebGPU before CPU separately for the requested duration", async t => {
  const requests = [];
  const liveHistories = { cpu: [], webgpu: [] };
  class SpeedWorker extends ResultWorker {
    postMessage(message) {
      requests.push(message);
      reply(this, finished(message.backend === "cpu" ? 1000 : 900, 2));
    }
  }
  const result = await runSpeedTest({ WorkerImpl: createBenchmarkClock(t).wrap(SpeedWorker), durationSeconds: 3, cpuWorkerSetting: "1", hardwareConcurrency: 1, places: [1n << 60n, 1n << 61n],
    onProgress: progress => liveHistories[progress.backend].push(progress.history) });
  assert.deepEqual([...new Set(requests.map(request => request.backend))], ["gpu", "cpu"]);
  assert.equal(result.cpu.elapsedSeconds, 4, "two places that each finish after two seconds");
  assert.equal(result.gpu.elapsedSeconds, 4);
  assert.equal(result.cpu.rate, 1000);
  assert.equal(result.gpu.rate, 900);
  assert.equal(result.recommendedBackend, "cpu");
  for (const backend of ["cpu", "gpu"]) {
    const history = result[backend].history;
    assert.equal(history.length, 30, "three seconds produces thirty fixed 100 ms samples");
    assert.deepEqual(history.map(point => point.elapsedSeconds),
      Array.from({ length: 30 }, (_, index) => Number(((index + 1) * 0.1).toFixed(2))));
  }
  for (const backend of ["cpu", "webgpu"]) {
    const snapshots = liveHistories[backend];
    assert.ok(snapshots.length > 1, "the graph is emitted during the run, including when a new place starts");
    for (let index = 1; index < snapshots.length; index++) {
      assert.ok(snapshots[index].length >= snapshots[index - 1].length,
        "the live graph buffer never loses earlier samples");
      assert.deepEqual(snapshots[index].slice(0, snapshots[index - 1].length), snapshots[index - 1]);
    }
  }
});

test("speed test gives the CPU the same length-16 places as the GPU", async t => {
  const requests = [];
  class TrackedWorker extends ResultWorker {
    postMessage(message) { requests.push(message); super.postMessage(message); }
  }
  const result = await runSpeedTest({ WorkerImpl: createBenchmarkClock(t).wrap(TrackedWorker), durationSeconds: 2,
    cpuWorkerSetting: "1", hardwareConcurrency: 1 });
  for (const request of requests) {
    assert.equal(request.type, "solve-unit", "every backend uses the campaign run's message");
    assert.equal(request.assignment.length, 16);
    assert.equal(request.intensity, "high");
  }
  const intervals = backend => requests.filter(request => request.backend === backend).map(request => request.assignment.interval);
  assert.deepEqual(intervals("cpu"), intervals("gpu"));
  assert.deepEqual(requests.filter(request => request.backend === "cpu").map(request => rangeOf(request)[0]), SPEED_TEST_PLACES);
  assert.equal(result.cpu.length, 16);
  assert.equal(result.gpu.length, 16);
  assert.equal(result.cpu.sampleKind, result.gpu.sampleKind);
});

test("every speed test place fits inside one range a run could be given", () => {
  assert.equal(new Set(SPEED_TEST_PLACES).size, SPEED_TEST_PLACES.length);
  for (const start of SPEED_TEST_PLACES)
    assert.equal(start / RANGE_SIZE, (start + SPEED_TEST_PLACE_SIZE - 1n) / RANGE_SIZE);
});

test("speed test times CPU workers itself, because they report no elapsed time", async t => {
  const clock = createBenchmarkClock(t);
  class RealCpuShapeWorker extends ResultWorker {
    postMessage(message) {
      if (message.backend === "gpu") return super.postMessage(message);
      // The clock moves by the claimed time; the controller must not rely on the claim.
      reply(this, { ...progressed(500, 1), workerClaim: true });
      reply(this, { ...progressed(500, 2), workerClaim: true });
    }
  }
  const Wrapped = clock.wrap(RealCpuShapeWorker);
  class StripClaim extends Wrapped {
    get onmessage() { return super.onmessage; }
    set onmessage(handler) {
      super.onmessage = event => {
        const { workerClaim, elapsedSeconds, ...data } = event.data;
        handler({ data: workerClaim ? data : event.data });
      };
    }
  }
  const result = await runSpeedTest({ WorkerImpl: StripClaim, durationSeconds: 2, places: ONE_PLACE, cpuWorkerSetting: "1", hardwareConcurrency: 1 });
  assert.equal(result.cpu.rate, 500);
  assert.equal(result.cpu.elapsedSeconds, 2);
});

test("speed test recommends the fastest measured evaluator, including multicore CPU", async t => {
  const requests = [];
  class MulticoreWorker extends ResultWorker {
    postMessage(message) {
      requests.push(message);
      const [start, end] = rangeOf(message);
      const multicore = end - start < SPEED_TEST_PLACE_SIZE;
      reply(this, finished(message.backend === "gpu" ? 500 : multicore ? 2000 : 1000, 1));
    }
  }
  const result = await runSpeedTest({ WorkerImpl: createBenchmarkClock(t).wrap(MulticoreWorker), durationSeconds: 2,
    cpuWorkerSetting: "2", hardwareConcurrency: 8 });
  const multicore = requests.map(rangeOf).filter(([start, end]) => end - start < SPEED_TEST_PLACE_SIZE);
  assert.ok(multicore.length >= 2 && multicore.length % 2 === 0);
  for (let index = 0; index < multicore.length; index += 2) {
    const [first, second] = multicore.slice(index, index + 2);
    assert.equal(first[1], second[0], "worker ranges are adjacent and nonoverlapping");
    assert.equal(second[1] - first[0], SPEED_TEST_PLACE_SIZE, "together they cover one place");
  }
  assert.equal(result.cpuWorkers, 2);
  assert.equal(result.cpu.rate, 1000);
  assert.equal(result.cpuMulticore.rate, 4000);
  assert.equal(result.gpu.rate, 500);
  assert.equal(result.fastestCpuBackend, "cpu-multicore");
  assert.equal(result.recommendedBackend, "cpu");
  assert.equal(result.fastestBackend, "cpu");
});

test("speed test continues to WebGPU after CPU fails and recommends the only available evaluator", async t => {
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
  const result = await runSpeedTest({ WorkerImpl: createBenchmarkClock(t).wrap(CpuUnavailableWorker), durationSeconds: 2, places: ONE_PLACE, cpuWorkerSetting: "1", hardwareConcurrency: 1 });
  assert.deepEqual(requested.slice(0, 2), ["gpu", "cpu"]);
  assert.equal(result.cpu.rate, undefined);
  assert.equal(result.gpu.rate, 1000);
  assert.equal(result.recommendedBackend, "gpu");
});

test("speed test continues to WebGPU and recommends CPU when GPU is unavailable", async t => {
  class GpuUnavailableWorker extends ResultWorker {
    postMessage({ backend }) {
      if (backend === "gpu") {
        setImmediate(() => this.onmessage?.({ data: { type: "error", message: "WebGPU unavailable in this worker" } }));
        return;
      }
      super.postMessage({ backend });
    }
  }
  const result = await runSpeedTest({ WorkerImpl: createBenchmarkClock(t).wrap(GpuUnavailableWorker), durationSeconds: 2, secureContext: true, cpuWorkerSetting: "1", hardwareConcurrency: 1 });
  assert.equal(result.cpu.rate, 100);
  assert.equal(result.gpu.rate, undefined);
  assert.equal(result.gpu.reason, "WebGPU isn’t available in this browser’s compute worker.");
  assert.equal(result.recommendedBackend, "cpu");
});

test("speed test handles the exact 30-second production configuration", async t => {
  const requests = [];
  class ThirtySecondWorker extends ResultWorker {
    postMessage({ backend }) { requests.push(backend); reply(this, finished(100, 10)); }
  }
  const result = await runSpeedTest({ WorkerImpl: createBenchmarkClock(t).wrap(ThirtySecondWorker), places: ONE_PLACE, cpuWorkerSetting: "1", hardwareConcurrency: 1 });
  assert.deepEqual(requests, ["gpu", "gpu", "gpu", "cpu", "cpu", "cpu"], "three 10-second rounds, with no separate warm-up");
  assert.equal(result.cpu.elapsedSeconds, 30);
  assert.equal(result.gpu.elapsedSeconds, 30);
});

test("speed test progress interrupts a long sample at the per-backend duration", async t => {
  const requests = [];
  class LongRunningWorker extends ResultWorker {
    postMessage({ backend }) {
      requests.push(backend);
      setImmediate(() => {
        this.onmessage?.({ data: progressed(1000, 1.5) });
        setTimeout(() => this.onmessage?.({ data: progressed(1000, 3) }), 1);
      });
    }
  }
  const result = await runSpeedTest({ WorkerImpl: createBenchmarkClock(t).wrap(LongRunningWorker), durationSeconds: 3, places: ONE_PLACE, cpuWorkerSetting: "1", hardwareConcurrency: 1 });
  assert.deepEqual(requests, ["gpu", "cpu"]);
  assert.equal(result.cpu.elapsedSeconds, 3);
  assert.equal(result.gpu.elapsedSeconds, 3);
  assert.equal(result.cpu.rate, 1000);
  for (const backendResult of [result.cpu, result.gpu]) {
    assert.equal(backendResult.history.length, 30);
    assert.ok(backendResult.history.every((point, index) =>
      point.elapsedSeconds === Number(((index + 1) * 0.1).toFixed(2)) && point.candidatesPerSecond === 1000));
  }
});

test("live and measured multicore speeds stay true when eight workers report almost together", async t => {
  const { SimulatedWorker } = simulateWorkers(t, message => message.backend === "gpu" ? 100_000_000 : 25_000_000);
  const live = [];
  const result = await runSpeedTest({ WorkerImpl: SimulatedWorker, cpuWorkerSetting: "8", hardwareConcurrency: 10,
    onProgress: progress => { if (progress.backend === "cpu-multicore" && progress.rate) live.push(progress.rate); } });
  near(result.cpuMulticore.rate, 200_000_000, 0.001);
  assert.ok(live.length > 100);
  for (const rate of [...live, ...result.cpuMulticore.history.map(point => point.candidatesPerSecond)])
    near(rate, 200_000_000, 0.001, "live rate");
});

test("speed test averages the time per program, so easy places don't inflate the result", async t => {
  const places = [1n << 60n, 1n << 61n];
  const { SimulatedWorker } = simulateWorkers(t, message => rangeOf(message)[0] === places[0] ? 1_000_000 : 100_000);
  const result = await runSpeedTest({ WorkerImpl: SimulatedWorker, places, cpuWorkerSetting: "1", hardwareConcurrency: 1 });
  near(result.gpu.rate, 2 / (1 / 1_000_000 + 1 / 100_000), 0.001);
  near(result.cpu.rate, result.gpu.rate, 0.001);
});

test("the time a worker takes to start is not counted", async t => {
  const { SimulatedWorker } = simulateWorkers(t, () => 1_000_000, { startSeconds: 1.5 });
  const result = await runSpeedTest({ WorkerImpl: SimulatedWorker, cpuWorkerSetting: "1", hardwareConcurrency: 1 });
  near(result.gpu.rate, 1_000_000, 0.001);
});

test("a slow CPU stops after one full round, and a close one measures as long as WebGPU", async t => {
  for (const [cpuRate, rounds] of [[400_000, 1], [600_000, 3]]) {
    const { SimulatedWorker, requests } = simulateWorkers(t, message => message.backend === "gpu" ? 1_000_000 : cpuRate);
    const result = await runSpeedTest({ WorkerImpl: SimulatedWorker, cpuWorkerSetting: "1", hardwareConcurrency: 1 });
    const visited = requests.filter(request => request.backend === "cpu").map(request => rangeOf(request)[0]);
    assert.deepEqual(visited, Array.from({ length: rounds }, () => SPEED_TEST_PLACES).flat());
    near(result.cpu.elapsedSeconds, rounds * 10, 0.15, "seconds");
    t.mock.restoreAll();
  }
});

test("a finished evaluator's measured speed is available while the next one runs", async t => {
  const { SimulatedWorker } = simulateWorkers(t, message => message.backend === "gpu" ? 1_000_000 : 300_000);
  const seen = [];
  const result = await runSpeedTest({ WorkerImpl: SimulatedWorker, cpuWorkerSetting: "1", hardwareConcurrency: 1,
    onProgress: progress => seen.push([progress.backend, progress.averages]) });
  assert.ok(seen.filter(([backend]) => backend === "webgpu").every(([, averages]) => averages.webgpu === undefined));
  assert.ok(seen.filter(([backend]) => backend === "cpu").every(([, averages]) => averages.webgpu === result.gpu.rate));
});

test("speed-test graph keeps the full timeline and smooths interval throughput", async t => {
  class NoisyLongRunWorker extends ResultWorker {
    postMessage() {
      setImmediate(() => {
        // A burst in the first report would spike a graph of raw rates.
        const burst = 1_000_000;
        for (let index = 1; index <= 400 && !this.terminated; index++)
          this.onmessage?.({ data: { type: "solve-progress", completed: String(burst + index * 75_000),
            total: "68719476736", elapsedSeconds: index * 0.075 } });
      });
    }
  }
  const result = await runSpeedTest({ WorkerImpl: createBenchmarkClock(t).wrap(NoisyLongRunWorker), durationSeconds: 30, places: ONE_PLACE, cpuWorkerSetting: "1", hardwareConcurrency: 1 });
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
