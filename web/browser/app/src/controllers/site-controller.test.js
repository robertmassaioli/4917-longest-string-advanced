import assert from "node:assert/strict";
import test from "node:test";
import { createSiteController } from "./site-controller.js";

test("speed test saves Automatic with WebGPU first as the preferred path", async () => {
  const values = new Map([["p18-run-configuration-v1", JSON.stringify({ mode: "manual", intensity: "low", cpuWorkers: "1" })]]);
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const events = [];
  const select = { value: "auto", dispatchEvent: event => events.push(event.type) };
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => select } });
  class BenchmarkWorker {
    postMessage({ backend, length }) {
      const rate = backend === "webgpu" ? 200 : 100;
      setImmediate(() => this.onmessage?.({ data: { type: "search-result", result: {
        backend, candidateIdsPerSecond: rate, elapsedSeconds: length === 1 ? 1 : 30,
        candidateIdsVisited: rate * (length === 1 ? 1 : 30),
      } } }));
    }
    terminate() {}
  }

  try {
    const controller = createSiteController({ WorkerImpl: BenchmarkWorker });
    await controller.runSpeedTest();
    assert.equal(select.value, "auto");
    assert.deepEqual(events, ["change"]);
    assert.deepEqual(JSON.parse(values.get("p18-run-configuration-v1")), { mode: "manual", intensity: "low", cpuWorkers: "1", backend: "auto", recommendedBackend: "gpu" });
    assert.equal(controller.getSnapshot().speedTest.result.recommendedBackend, "gpu");
    controller.dispose();
  } finally {
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else delete globalThis.localStorage;
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else delete globalThis.document;
  }
});

test("speed test reads configured CPU workers and keeps Automatic as the run setting", async () => {
  const values = new Map([["p18-run-configuration-v1", JSON.stringify({ backend: "auto", cpuWorkers: "2" })]]);
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => null } });
  const requests = [];
  class ConfiguredWorker {
    postMessage(message) {
      requests.push(message);
      const rate = message.backend === "webgpu" ? 100 : message.range ? 200 : 50;
      setImmediate(() => this.onmessage?.({ data: { type: "search-result", result: {
        backend: message.backend, candidateIdsPerSecond: rate,
        elapsedSeconds: message.length === 1 ? 1 : 30, candidateIdsVisited: rate * (message.length === 1 ? 1 : 30),
      } } }));
    }
    terminate() {}
  }
  try {
    const controller = createSiteController({ WorkerImpl: ConfiguredWorker });
    await controller.runSpeedTest();
    const multiRanges = requests.filter(request => request.range && request.backend === "cpu");
    assert.ok(multiRanges.length >= 4);
    assert.equal(controller.getSnapshot().speedTest.result.cpuWorkers, 2);
    assert.equal(controller.getSnapshot().speedTest.result.recommendedBackend, "gpu");
    controller.dispose();
  } finally {
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else delete globalThis.localStorage;
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else delete globalThis.document;
  }
});
