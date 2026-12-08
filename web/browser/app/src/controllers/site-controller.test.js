import assert from "node:assert/strict";
import test from "node:test";
import { createSiteController } from "./site-controller.js";

test("winner reads validate provenance and keep personal API reads behind authentication", async () => {
  const calls=[];
  const publicRecord={alias:"MintFox",aliasSelected:true,robohashId:"00000000-0000-4000-8000-000000000001",contributionRank:1,programLength:2,program:"8A",candidateId:"5",outputLength:"44",semanticsRevision:"sem-v1",candidateRange:{startId:"0",endId:"16"}};
  const personalRecord={programLength:2,program:"8A",candidateId:"5",outputLength:"44",semanticsRevision:"sem-v1",candidateRange:{startId:"0",endId:"16"}};
  const makeFetch=authenticated=>async url=>{
    calls.push(url);
    let status=200, body={};
    if(url==="/api/account/session"){status=authenticated?200:401;body={authenticated};}
    else if(url==="/api/campaigns")body={items:[]};
    else if(url==="/api/leaderboard/contributions?limit=20")body={refreshedAtMs:1,rows:[]};
    else if(url==="/api/leaderboard/winners?limit=20")body={refreshedAtMs:1,rows:[publicRecord]};
    else if(url==="/api/account/winners")body={rows:[personalRecord]};
    return new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}});
  };
  class WorkerStub { postMessage() {} terminate() {} }
  const guest=createSiteController({fetchImpl:makeFetch(false),WorkerImpl:WorkerStub}); await guest.initialize();
  assert.equal(guest.getSnapshot().publicWinners.rows[0].program,"8A");
  assert.equal(guest.getSnapshot().personalWinners.state,"hidden");
  assert.equal(calls.includes("/api/account/winners"),false); guest.dispose();
  const account=createSiteController({fetchImpl:makeFetch(true),WorkerImpl:WorkerStub}); await account.initialize();
  assert.equal(account.getSnapshot().personalWinners.rows[0].candidateRange.endId,"16");
  account.dispose();
});

test("winner read rejects invalid program length and candidate provenance", async () => {
  const routes={
    "/api/account/session":{authenticated:false}, "/api/campaigns":{items:[]},
    "/api/leaderboard/contributions?limit=20":{refreshedAtMs:1,rows:[]},
    "/api/leaderboard/winners?limit=20":{refreshedAtMs:1,rows:[{alias:"MintFox",aliasSelected:true,robohashId:"00000000-0000-4000-8000-000000000001",contributionRank:1,programLength:2,program:"8",candidateId:"5",outputLength:"44",semanticsRevision:"sem-v1",candidateRange:{startId:"9",endId:"4"}}]},
  };
  class WorkerStub { postMessage() {} terminate() {} }
  const controller=createSiteController({fetchImpl:async url=>new Response(JSON.stringify(routes[url]??{}),{status:200}),WorkerImpl:WorkerStub});
  await controller.initialize(); assert.equal(controller.getSnapshot().publicWinners.state,"error"); controller.dispose();
});

test("speed test saves the fastest measured evaluator as the preferred path", async () => {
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
    assert.equal(select.value, "gpu");
    assert.deepEqual(events, ["change"]);
    assert.deepEqual(JSON.parse(values.get("p18-run-configuration-v1")), { mode: "manual", intensity: "low", cpuWorkers: "1", backend: "gpu", recommendedBackend: "gpu" });
    assert.equal(controller.getSnapshot().speedTest.result.recommendedBackend, "gpu");
    assert.equal(JSON.parse(values.get("p18-last-speed-test-v1")).recommendedBackend, "gpu");
    controller.dispose();
  } finally {
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else delete globalThis.localStorage;
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else delete globalThis.document;
  }
});

test("speed test reads configured CPU workers and selects the fastest measured evaluator", async () => {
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
    assert.equal(controller.getSnapshot().speedTest.result.recommendedBackend, "cpu");
    controller.dispose();
  } finally {
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else delete globalThis.localStorage;
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else delete globalThis.document;
  }
});
