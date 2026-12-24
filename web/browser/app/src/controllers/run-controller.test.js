import test from "node:test";
import assert from "node:assert/strict";
import { createRunController } from "./run-controller.js";
import { CampaignListResponse } from "../../../protobuf-api.js";

const RANGE_SIZE = 68_719_476_736n;
const ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";

function fakeStorage() {
  const entries = new Map();
  return { getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key) };
}

async function waitFor(predicate, description) {
  const stopAt = Date.now() + 1_000;
  while (Date.now() < stopAt) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

test("controller leases, evaluates, durably queues, and acknowledges a complete range", async () => {
  const assignment = { jobId: "job-1", campaignId: "campaign-1", prefix: "0000000", length: 16,
    interval: { startId: "0", endId: RANGE_SIZE.toString() },
    lease: { generation: "1", token: "lease-token", expiresAt: new Date(Date.now() + 60_000).toISOString() },
    evaluator: { semanticsRevision: "semantics-v1", buildId: "build-v1" } };
  const queued = [];
  let sequence = 0;
  const apiImpl = {
    reservationConfig: async () => ({ maxLeaseDurationMs: 86_400_000 }),
    request: async (path, body) => {
      if (path.endsWith("/leases")) return { status: "leased", assignments: [assignment] };
      if (path.endsWith("/results:batch")) return { outcomes: [{ submissionId: body.submissions[0].submissionId,
        status: "accepted", receipt: { accepted: true } }] };
      return { outstandingCandidates: "0", submittedCandidates: RANGE_SIZE.toString(), receipts: [] };
    },
  };
  class WorkerFake {
    postMessage(message) {
      if (message.type !== "solve-unit") return;
      queueMicrotask(() => this.onmessage({ data: { type: "solve-result", backendUsed: "cpu", result: {
        protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
        leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
        outcomes: { halted: RANGE_SIZE.toString(), cycled: "0", pruned: "0", errors: "0" }, winnersByLength: {},
      } } }));
    }
    terminate() {}
  }
  const controller = createRunController({ apiImpl, WorkerImpl: WorkerFake, storage: fakeStorage(),
    navigatorImpl: { hardwareConcurrency: 4, onLine: true }, documentImpl: { addEventListener() {}, removeEventListener() {} },
    uuid: () => `id-${++sequence}`,
    getSpeedTest: () => ({ recommendedBackend: "cpu", fastestCpuBackend: "cpu", cpuWorkers: 1,
      cpu: { rate: 1_000_000_000 } }),
    uploadQueue: {
      async getPendingUploads() { return [...queued]; },
      async putPendingUpload(record) { queued.push({ ...record, payload: record }); },
      async deletePendingUploads(ids) { for (const id of ids) queued.splice(queued.findIndex(record => record.submissionId === id), 1); },
      receiptMatchesPayload: () => true,
    },
  });
  controller.setAccountState("signed-in", ACCOUNT_ID);
  const config = { campaignId: "campaign-1", length: 16, mode: "count", allowance: "1",
    unitSize: RANGE_SIZE.toString(), backend: "cpu", cpuWorkers: "1", intensity: "balanced" };
  const preflight = { result: { recommendedBackend: "cpu", fastestCpuBackend: "cpu", cpuWorkers: 1 },
    plan: { batchSize: 1, batchUploadEligible: false } };
  await controller.start(config, preflight);
  await controller.start(config, preflight);

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`run did not complete: ${JSON.stringify(controller.getSnapshot())}`)), 1_000);
    const check = () => {
      if (controller.getSnapshot().state === "completed") { clearTimeout(timeout); resolve(); }
      else setTimeout(check, 0);
    };
    check();
  });
  assert.equal(controller.getSnapshot().progress.prefix, "0000000");
  assert.equal(controller.getSnapshot().progress.phase, "complete");
  assert.equal(queued.length, 0, controller.getSnapshot().uploadMessage);
  assert.match(controller.getSnapshot().uploadMessage, /receipt recorded/);
  controller.dispose();
});

test("controller refuses to start work while signed out", async () => {
  const controller = createRunController({ apiImpl: {}, storage: fakeStorage() });
  await assert.rejects(controller.start({ campaignId: "campaign-1" }), /Sign in/);
  controller.dispose();
});

test("pause retains the active assignment and resume completes that same range", async () => {
  const storage = fakeStorage();
  const assignment = { jobId: "job-resume", campaignId: "campaign-1", prefix: "1234567", length: 16,
    interval: { startId: (0x1234567n << 36n).toString(), endId: ((0x1234567n << 36n) + RANGE_SIZE).toString() },
    lease: { generation: "2", token: "lease-resume", expiresAt: new Date(Date.now() + 60_000).toISOString() },
    evaluator: { semanticsRevision: "semantics-v1", buildId: "build-v1" } };
  let workerCount = 0;
  let workerStarted = false;
  class WorkerFake {
    constructor() { this.id = ++workerCount; }
    postMessage(message) {
      if (message.type === "cancel") return queueMicrotask(() => this.onmessage({ data: { type: "solve-cancelled" } }));
      if (message.type !== "solve-unit") return;
      workerStarted = true;
      if (this.id === 1) return;
      queueMicrotask(() => this.onmessage({ data: { type: "solve-result", backendUsed: "cpu", result: {
        protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
        leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
        outcomes: { halted: "0", cycled: "0", pruned: RANGE_SIZE.toString(), errors: "0" }, winnersByLength: {},
      } } }));
    }
    terminate() {}
  }
  const apiImpl = { reservationConfig: async () => ({ maxLeaseDurationMs: 86_400_000 }), request: async path => {
    if (path.endsWith("/leases")) return { status: "leased", assignments: [assignment] };
    if (path.endsWith("/results:batch")) return { outcomes: [] };
    return { outstandingCandidates: "0", submittedCandidates: "0", receipts: [] };
  } };
  const common = { apiImpl, WorkerImpl: WorkerFake, storage,
    navigatorImpl: { hardwareConcurrency: 4, onLine: true }, documentImpl: { addEventListener() {}, removeEventListener() {} },
    uuid: () => `pause-${workerCount}`, getSpeedTest: () => ({ cpu: { rate: 1_000_000_000 } }),
    uploadQueue: { async getPendingUploads() { return []; }, async putPendingUpload() {}, async deletePendingUploads() {}, receiptMatchesPayload: () => true } };
  const controller = createRunController(common);
  controller.setAccountState("signed-in", ACCOUNT_ID);
  await controller.start({ campaignId: "campaign-1", length: 16, mode: "count", allowance: "1", backend: "cpu", cpuWorkers: "1" },
    { result: { recommendedBackend: "cpu" }, plan: { batchSize: 1, batchUploadEligible: false } });
  await waitFor(() => workerStarted && controller.getSnapshot().progress?.phase === "received", "the assigned worker to start");
  await controller.pause();
  await waitFor(() => controller.getSnapshot().state === "paused", "pause completion");
  const saved = JSON.parse(storage.getItem(`p18-browser-solve-run-v4:${ACCOUNT_ID}`));
  assert.equal(saved.activeAssignment.jobId, assignment.jobId);
  controller.dispose();
  const campaignBytes = new CampaignListResponse().serializeBinary();
  const restored = createRunController({ ...common, fetchImpl: async () => ({ ok: true,
    headers: { get: () => "application/protobuf" },
    arrayBuffer: async () => campaignBytes.buffer.slice(campaignBytes.byteOffset, campaignBytes.byteOffset + campaignBytes.byteLength) }) });
  await restored.initialize();
  restored.setAccountState("signed-in", ACCOUNT_ID);
  assert.equal(restored.getSnapshot().state, "paused");
  assert.equal(restored.getSnapshot().runInfo.activeAssignment.jobId, assignment.jobId);
  await restored.resume();
  await waitFor(() => restored.getSnapshot().progress?.phase === "complete", "resumed range completion");
  assert.equal(workerCount, 2);
  assert.equal(restored.getSnapshot().runInfo.completedLocal, RANGE_SIZE.toString());
  restored.dispose();
});

test("waiting lease requests retry with the same stable request ID", async () => {
  const assignment = { jobId: "job-wait", campaignId: "campaign-1", prefix: "0000000", length: 16,
    interval: { startId: "0", endId: RANGE_SIZE.toString() },
    lease: { generation: "1", token: "lease-wait", expiresAt: new Date(Date.now() + 60_000).toISOString() },
    evaluator: { semanticsRevision: "semantics-v1", buildId: "build-v1" } };
  const requests = [];
  const apiImpl = { reservationConfig: async () => ({ maxLeaseDurationMs: 86_400_000 }), request: async (path, body) => {
    if (path.endsWith("/leases")) {
      requests.push(body.requestId);
      return requests.length === 1 ? { status: "waiting" } : { status: "leased", assignments: [assignment] };
    }
    if (path.endsWith("/results:batch")) return { outcomes: [{ submissionId: body.submissions[0].submissionId,
      status: "accepted", receipt: {} }] };
    return { outstandingCandidates: "0", submittedCandidates: "0", receipts: [] };
  } };
  class WorkerFake {
    postMessage(message) {
      if (message.type !== "solve-unit") return;
      queueMicrotask(() => this.onmessage({ data: { type: "solve-result", result: {
        jobId: assignment.jobId, campaignId: assignment.campaignId, leaseGeneration: "1", evaluator: assignment.evaluator,
        outcomes: { halted: "0", cycled: RANGE_SIZE.toString(), pruned: "0", errors: "0" }, winnersByLength: {},
      }, backendUsed: "cpu" } }));
    }
    terminate() {}
  }
  const controller = createRunController({ apiImpl, WorkerImpl: WorkerFake, storage: fakeStorage(),
    navigatorImpl: { onLine: true }, documentImpl: { addEventListener() {}, removeEventListener() {} }, uuid: () => "stable-id",
    getSpeedTest: () => ({ cpu: { rate: 1_000_000_000 } }),
    uploadQueue: { async getPendingUploads() { return []; }, async putPendingUpload() {}, async deletePendingUploads() {}, receiptMatchesPayload: () => true } });
  controller.setAccountState("signed-in", ACCOUNT_ID);
  await controller.start({ campaignId: "campaign-1", length: 16, mode: "count", allowance: "1", backend: "cpu", cpuWorkers: "1" },
    { result: { recommendedBackend: "cpu" }, plan: { batchSize: 1, batchUploadEligible: false } });
  await waitFor(() => controller.getSnapshot().state === "completed", "completion after the lease becomes available");
  assert.equal(requests.length, 2);
  assert.equal(requests[0], requests[1]);
  controller.dispose();
});

test("invalid server assignments fail closed before starting an evaluator", async () => {
  let workersStarted = 0;
  const bad = { jobId: "job-bad", campaignId: "other-campaign", prefix: "0000000", length: 16,
    interval: { startId: "0", endId: RANGE_SIZE.toString() }, lease: { generation: "1", token: "token", expiresAt: new Date(Date.now() + 60_000).toISOString() },
    evaluator: { semanticsRevision: "semantics-v1", buildId: "build-v1" } };
  class WorkerFake { constructor() { workersStarted++; } postMessage() {} terminate() {} }
  const controller = createRunController({ WorkerImpl: WorkerFake, storage: fakeStorage(), apiImpl: {
    reservationConfig: async () => ({ maxLeaseDurationMs: 86_400_000 }),
    request: async path => path.endsWith("/leases") ? { status: "leased", assignments: [bad] }
      : { outstandingCandidates: "0", submittedCandidates: "0", receipts: [] },
  }, navigatorImpl: { onLine: true }, documentImpl: { addEventListener() {}, removeEventListener() {} },
    getSpeedTest: () => ({ cpu: { rate: 1_000_000_000 } }),
    uploadQueue: { async getPendingUploads() { return []; }, async putPendingUpload() {}, async deletePendingUploads() {}, receiptMatchesPayload: () => true } });
  controller.setAccountState("signed-in", ACCOUNT_ID);
  await controller.start({ campaignId: "campaign-1", length: 16, mode: "manual", allowance: "1", backend: "cpu" },
    { result: { recommendedBackend: "cpu" }, plan: { batchSize: 1, batchUploadEligible: false } });
  await waitFor(() => controller.getSnapshot().running === false, "the invalid assignment check");
  assert.equal(controller.getSnapshot().state, "failed", JSON.stringify(controller.getSnapshot()));
  assert.equal(workersStarted, 0);
  assert.match(controller.getSnapshot().message, /invalid candidate-range assignment/i);
  controller.dispose();
});

test("failed receipt upload stays queued and pauses before requesting more work", async () => {
  const assignment = { jobId: "job-upload-retry-1", campaignId: "campaign-1", prefix: "0000000", length: 16,
    interval: { startId: "0", endId: RANGE_SIZE.toString() },
    lease: { generation: "1", token: "lease-upload", expiresAt: new Date(Date.now() + 60_000).toISOString() },
    evaluator: { semanticsRevision: "semantics-v1", buildId: "build-v1" } };
  const nextAssignment = { ...assignment, jobId: "job-upload-retry-2", prefix: "0000001",
    interval: { startId: RANGE_SIZE.toString(), endId: (RANGE_SIZE * 2n).toString() },
    lease: { generation: "2", token: "lease-upload-2", expiresAt: new Date(Date.now() + 60_000).toISOString() } };
  const queued = [];
  let uploadAvailable = false;
  let leaseRequests = 0;
  const apiImpl = { reservationConfig: async () => ({ maxLeaseDurationMs: 86_400_000 }), request: async (path, body) => {
    if (path.endsWith("/leases")) { leaseRequests++; return { status: "leased", assignments: [leaseRequests === 1 ? assignment : nextAssignment] }; }
    if (path.endsWith("/results:batch")) {
      if (!uploadAvailable) throw new Error("offline");
      return { outcomes: body.submissions.map(item => ({ submissionId: item.submissionId, status: "accepted", receipt: {} })) };
    }
    return { outstandingCandidates: "0", submittedCandidates: "0", receipts: [] };
  } };
  class WorkerFake {
    postMessage(message) {
      if (message.type !== "solve-unit") return;
      const current = message.assignment;
      const size = BigInt(current.interval.endId) - BigInt(current.interval.startId);
      queueMicrotask(() => this.onmessage({ data: { type: "solve-result", backendUsed: "cpu", result: {
        jobId: current.jobId, campaignId: current.campaignId, leaseGeneration: current.lease.generation, evaluator: current.evaluator,
        outcomes: { halted: size.toString(), cycled: "0", pruned: "0", errors: "0" }, winnersByLength: {},
      } } }));
    }
    terminate() {}
  }
  const storage = fakeStorage();
  const controller = createRunController({ apiImpl, WorkerImpl: WorkerFake, storage,
    navigatorImpl: { onLine: true }, documentImpl: { addEventListener() {}, removeEventListener() {} }, uuid: () => "upload-retry-id",
    getSpeedTest: () => ({ cpu: { rate: 1_000_000_000 } }),
    uploadQueue: { async getPendingUploads() { return [...queued]; },
      async putPendingUpload(record) { queued.push({ ...record, payload: record }); },
      async deletePendingUploads(ids) { for (const id of ids) queued.splice(queued.findIndex(record => record.submissionId === id), 1); },
      receiptMatchesPayload: () => true } });
  controller.setAccountState("signed-in", ACCOUNT_ID);
  await controller.start({ campaignId: "campaign-1", length: 16, mode: "count", allowance: "2", backend: "cpu", cpuWorkers: "1" },
    { result: { recommendedBackend: "cpu" }, plan: { batchSize: 1, batchUploadEligible: false } });
  await waitFor(() => controller.getSnapshot().state === "paused", "the failed upload to pause the run");
  assert.equal(queued.length, 1);
  assert.equal(leaseRequests, 1, "no additional work should be leased while a receipt is pending");
  assert.match(controller.getSnapshot().uploadMessage, /remains queued locally/);

  uploadAvailable = true;
  await controller.resume();
  await waitFor(() => controller.getSnapshot().state === "completed", "queued receipt delivery and run completion");
  assert.equal(queued.length, 0);
  assert.equal(leaseRequests, 2);
  assert.match(controller.getSnapshot().uploadMessage, /receipt recorded/);
  controller.dispose();
});

test("stop during evaluation cancels the worker without submitting partial work", async () => {
  const assignment = { jobId: "job-stop", campaignId: "campaign-1", prefix: "0000000", length: 16,
    interval: { startId: "0", endId: RANGE_SIZE.toString() },
    lease: { generation: "1", token: "lease-stop", expiresAt: new Date(Date.now() + 60_000).toISOString() },
    evaluator: { semanticsRevision: "semantics-v1", buildId: "build-v1" } };
  let started = false;
  let queued = 0;
  let leaseRequests = 0;
  class WorkerFake {
    postMessage(message) {
      if (message.type === "solve-unit") started = true;
      if (message.type === "cancel") queueMicrotask(() => this.onmessage({ data: { type: "solve-cancelled" } }));
    }
    terminate() {}
  }
  const controller = createRunController({ WorkerImpl: WorkerFake, storage: fakeStorage(),
    apiImpl: { reservationConfig: async () => ({ maxLeaseDurationMs: 86_400_000 }), request: async path => {
      if (path.endsWith("/leases")) { leaseRequests++; return { status: "leased", assignments: [assignment] }; }
      return { outstandingCandidates: "0", submittedCandidates: "0", receipts: [] };
    } },
    navigatorImpl: { onLine: true }, documentImpl: { addEventListener() {}, removeEventListener() {} },
    getSpeedTest: () => ({ cpu: { rate: 1_000_000_000 } }),
    uploadQueue: { async getPendingUploads() { return []; }, async putPendingUpload() { queued++; },
      async deletePendingUploads() {}, receiptMatchesPayload: () => true } });
  controller.setAccountState("signed-in", ACCOUNT_ID);
  await controller.start({ campaignId: "campaign-1", length: 16, mode: "manual", backend: "cpu", cpuWorkers: "1" },
    { result: { recommendedBackend: "cpu" }, plan: { batchSize: 1, batchUploadEligible: false } });
  await waitFor(() => started, "the evaluator to start");
  await controller.pause();
  await controller.stop();
  await waitFor(() => controller.getSnapshot().state === "stopped", "stop to complete");
  assert.equal(queued, 0);
  assert.equal(leaseRequests, 1);
  controller.dispose();
});

test("disposing the controller cancels and terminates an in-flight worker", async () => {
  const assignment = { jobId: "job-dispose", campaignId: "campaign-1", prefix: "0000000", length: 16,
    interval: { startId: "0", endId: RANGE_SIZE.toString() },
    lease: { generation: "1", token: "lease-dispose", expiresAt: new Date(Date.now() + 60_000).toISOString() },
    evaluator: { semanticsRevision: "semantics-v1", buildId: "build-v1" } };
  let started = false;
  let terminated = false;
  class WorkerFake {
    postMessage(message) {
      if (message.type === "solve-unit") started = true;
      if (message.type === "cancel") queueMicrotask(() => this.onmessage({ data: { type: "solve-cancelled" } }));
    }
    terminate() { terminated = true; }
  }
  const controller = createRunController({ WorkerImpl: WorkerFake, storage: fakeStorage(),
    apiImpl: { reservationConfig: async () => ({ maxLeaseDurationMs: 86_400_000 }), request: async path => path.endsWith("/leases")
      ? { status: "leased", assignments: [assignment] } : { outstandingCandidates: "0", submittedCandidates: "0", receipts: [] } },
    navigatorImpl: { onLine: true }, documentImpl: { addEventListener() {}, removeEventListener() {} },
    getSpeedTest: () => ({ cpu: { rate: 1_000_000_000 } }),
    uploadQueue: { async getPendingUploads() { return []; }, async putPendingUpload() {}, async deletePendingUploads() {}, receiptMatchesPayload: () => true } });
  controller.setAccountState("signed-in", ACCOUNT_ID);
  await controller.start({ campaignId: "campaign-1", length: 16, mode: "manual", backend: "cpu", cpuWorkers: "1" },
    { result: { recommendedBackend: "cpu" }, plan: { batchSize: 1, batchUploadEligible: false } });
  await waitFor(() => started, "the evaluator to start");
  controller.dispose();
  await waitFor(() => terminated, "the worker to terminate after cancellation");
});
