import assert from "node:assert/strict";
import test from "node:test";
import { AccountSessionResponse, Campaign, CampaignListResponse, CandidateRange, ContributionLeaderboardResponse,
  PersonalWinnersResponse, ValidatedWinner, WinnerLeaderboardResponse } from "../../../protobuf-api.js";
import { createSiteController } from "./site-controller.js";

const campaignResponse = (items = [], status = 200) => {
  const response = new CampaignListResponse();
  response.setItemsList(items.map(item => new Campaign().setCampaignId(item.campaignId).setLength(item.length)));
  return new Response(response.serializeBinary(), { status, headers: { "content-type": "application/protobuf" } });
};
const accountResponse = (authenticated = false, status = authenticated ? 200 : 401) => {
  const response = new AccountSessionResponse().setAuthenticated(authenticated);
  return new Response(response.serializeBinary(), { status, headers: { "content-type": "application/protobuf" } });
};
const winner = value => {
  const response = new ValidatedWinner().setProgramLength(value.programLength).setProgram(value.program)
    .setCandidateId(value.candidateId).setOutputLength(value.outputLength).setSemanticsRevision(value.semanticsRevision)
    .setCandidateRange(new CandidateRange().setStartId(value.candidateRange.startId).setEndId(value.candidateRange.endId));
  if (value.alias !== undefined) response.setAlias(value.alias).setAliasSelected(value.aliasSelected).setRobohashId(value.robohashId).setContributionRank(value.contributionRank);
  return response;
};
const protoResponse = (message, status = 200) => new Response(message.serializeBinary(), { status,
  headers: { "content-type": "application/protobuf" } });

test("winner reads validate provenance and keep personal API reads behind authentication", async () => {
  const calls=[];
  const publicRecord={alias:"MintFox",aliasSelected:true,robohashId:"00000000-0000-4000-8000-000000000001",contributionRank:1,programLength:2,program:"8A",candidateId:"5",outputLength:"44",semanticsRevision:"sem-v1",candidateRange:{startId:"0",endId:"16"}};
  const personalRecord={programLength:2,program:"8A",candidateId:"5",outputLength:"44",semanticsRevision:"sem-v1",candidateRange:{startId:"0",endId:"16"}};
  const makeFetch=authenticated=>async (url, init)=>{
    calls.push(url);
    if(url==="/api/v1/campaigns") {
      assert.equal(init.headers.Accept,"application/protobuf");
      assert.equal(init.credentials,"same-origin");
      assert.equal(init.cache,"no-store");
      return campaignResponse();
    }
    if(url==="/api/v1/account/session") {
      assert.equal(init.headers.Accept,"application/protobuf");
      assert.equal(init.credentials,"same-origin");
      assert.equal(init.cache,"no-store");
      return accountResponse(authenticated);
    }
    if(url==="/api/v1/leaderboard/contributions?limit=20") {
      assert.equal(init.headers.Accept,"application/protobuf");
      return protoResponse(new ContributionLeaderboardResponse().setRefreshedAtMs("1"));
    }
    if(url==="/api/v1/leaderboard/winners?limit=20") {
      assert.equal(init.headers.Accept,"application/protobuf");
      const message=new WinnerLeaderboardResponse().setRefreshedAtMs("1"); message.addRows(winner(publicRecord)); return protoResponse(message);
    }
    if(url==="/api/v1/account/winners") { const message=new PersonalWinnersResponse(); message.addRows(winner(personalRecord)); return protoResponse(message); }
    return new Response("{}",{status:404,headers:{"content-type":"application/json"}});
  };
  class WorkerStub { postMessage() {} terminate() {} }
  const guest=createSiteController({fetchImpl:makeFetch(false),WorkerImpl:WorkerStub}); await guest.initialize();
  assert.equal(guest.getSnapshot().publicWinners.rows[0].program,"8A");
  assert.equal(guest.getSnapshot().personalWinners.state,"hidden");
  assert.equal(calls.includes("/api/v1/account/winners"),false); guest.dispose();
  const account=createSiteController({fetchImpl:makeFetch(true),WorkerImpl:WorkerStub}); await account.initialize();
  assert.equal(account.getSnapshot().personalWinners.rows[0].candidateRange.endId,"16");
  account.dispose();
});

test("winner read rejects invalid program length and candidate provenance", async () => {
  const routes={
    "/api/v1/account/session":accountResponse(false),
  };
  class WorkerStub { postMessage() {} terminate() {} }
  const controller=createSiteController({fetchImpl:async (url, init)=>url==="/api/v1/campaigns"
    ? campaignResponse([{campaignId:"longest-program-search",length:16}])
    : url==="/api/v1/account/session" ? accountResponse(false)
      : url==="/api/v1/leaderboard/contributions?limit=20" ? protoResponse(new ContributionLeaderboardResponse().setRefreshedAtMs("1"))
        : url==="/api/v1/leaderboard/winners?limit=20" ? (()=>{const message=new WinnerLeaderboardResponse().setRefreshedAtMs("1"); message.addRows(winner({alias:"MintFox",aliasSelected:true,robohashId:"00000000-0000-4000-8000-000000000001",contributionRank:1,programLength:2,program:"8",candidateId:"5",outputLength:"44",semanticsRevision:"sem-v1",candidateRange:{startId:"9",endId:"4"}})); return protoResponse(message);})()
          : new Response("{}",{status:404,headers:{"content-type":"application/json"}}),WorkerImpl:WorkerStub});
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
    postMessage(message) {
      const { backend, length } = message;
      const rate = backend === "gpu" ? 200 : 100;
      if (message.type === "solve-unit") {
        const elapsedSeconds = message.warmup ? 1 : 30;
        setImmediate(() => this.onmessage?.({ data: { type: "solve-result", backendUsed: "webgpu",
          benchmarkCandidatesPerSecond: rate, benchmarkElapsedSeconds: elapsedSeconds,
          benchmarkCandidateCount: rate * elapsedSeconds } }));
        return;
      }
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

test("Device Performance recommendation does not replace an explicitly selected prefix replay backend", async () => {
  const values = new Map([[
    "p18-run-configuration-v1", JSON.stringify({ backend: "prefix-replay-multicore", cpuWorkers: "3" }),
  ]]);
  const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const events = [];
  const select = { value: "prefix-replay-multicore", dispatchEvent: event => events.push(event.type) };
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: () => select } });
  class BenchmarkWorker {
    postMessage(message) {
      const rate = message.backend === "gpu" ? 200 : 100;
      if (message.type === "solve-unit") {
        const elapsedSeconds = message.warmup ? 1 : 30;
        setImmediate(() => this.onmessage?.({ data: { type: "solve-result", backendUsed: "webgpu",
          benchmarkCandidatesPerSecond: rate, benchmarkElapsedSeconds: elapsedSeconds,
          benchmarkCandidateCount: rate * elapsedSeconds } }));
        return;
      }
      setImmediate(() => this.onmessage?.({ data: { type: "search-result", result: {
        backend: message.backend, candidateIdsPerSecond: rate,
        elapsedSeconds: message.length === 1 ? 1 : 30, candidateIdsVisited: rate * (message.length === 1 ? 1 : 30),
      } } }));
    }
    terminate() {}
  }
  try {
    const controller = createSiteController({ WorkerImpl: BenchmarkWorker });
    await controller.runSpeedTest();
    assert.equal(select.value, "prefix-replay-multicore");
    assert.deepEqual(events, []);
    assert.deepEqual(JSON.parse(values.get("p18-run-configuration-v1")), {
      backend: "prefix-replay-multicore", cpuWorkers: "3", recommendedBackend: "cpu",
    });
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
      const rate = message.backend === "gpu" ? 100 : message.range ? 200 : 50;
      if (message.type === "solve-unit") {
        const elapsedSeconds = message.warmup ? 1 : 30;
        setImmediate(() => this.onmessage?.({ data: { type: "solve-result", backendUsed: "webgpu",
          benchmarkCandidatesPerSecond: rate, benchmarkElapsedSeconds: elapsedSeconds,
          benchmarkCandidateCount: rate * elapsedSeconds } }));
        return;
      }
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
