import assert from "node:assert/strict";
import test from "node:test";
import { runDeviceDetection } from "./device-detection-controller.js";

class ResultWorker {
  constructor(url) { this.url = url; this.terminated = false; }
  postMessage({ backend }) {
    setImmediate(() => this.onmessage?.({ data: { type: "search-result", result: {
      backend, candidateIdsPerSecond: backend === "cpu" ? 100 : 1000,
      elapsedSeconds: 2, candidateIdsVisited: 61_440,
    } } }));
  }
  terminate() { this.terminated = true; }
}

test("device detection measures CPU and then WebGPU with the same bounded fixture", async () => {
  const workers = [];
  class TrackedWorker extends ResultWorker { constructor(...args) { super(...args); workers.push(this); } }
  const result = await runDeviceDetection({ WorkerImpl: TrackedWorker });
  assert.equal(result.length, 4);
  assert.equal(result.testedCandidates, 61_440);
  assert.equal(result.cpu.rate, 100);
  assert.equal(result.gpu.rate, 1000);
  assert.deepEqual(workers.map(worker => worker.url), ["/evaluator-worker.js", "/evaluator-worker.js"]);
  assert.ok(workers.every(worker => worker.terminated));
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
