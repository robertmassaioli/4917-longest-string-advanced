import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { effectiveProgramLength, type AssignedInterval } from "../../../../shared/domain.ts";
import { CANDIDATE_RANGE_SIZE } from "../../../../shared/domain.ts";
import type { ObjectStore } from "../../../../coordinator/core/object-store.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";
import { NativeReplayExecutor, ReplaySupervisor } from "../../src/replay/replay-supervisor.ts";
import { FileObjectStore } from "../../src/stores/file-object-store.ts";

const replayExecutable = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../build/native-proposal18/4917-replay-worker");

test("portable winner executor uses the same bounded native P18R framing as the local scheduler", async () => {
  const executor = new NativeReplayExecutor({ executablePath: replayExecutable, semanticsRevision: "sem-v1", buildId: "native-build-test", instructionBudget: 100_000 });
  const result = await executor.runSlice({ length: 1, candidateId: "8", checkpoint: null });
  assert.equal(result.status, "halted");
  assert.equal(result.actualScore, "1");
  assert.match(result.steps, /^(0|[1-9][0-9]*)$/);
  assert.equal(result.checkpoint, undefined);
});

async function fixture(context: test.TestContext, length = 16, allowance = CANDIDATE_RANGE_SIZE.toString(), objectStore?: ObjectStore) {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-replay-"));
  const path = join(directory, "campaign.sqlite");
  let id = 0;
  let now = 1_800_000_000_000;
  const sessions = new Map<string, { accountId: string; campaignId: string }>();
  const makeService = () => {
    const service = new LocalDomainService(path, { clock: () => now, idFactory: () => `replay-id-${++id}`,
      ...(objectStore ? { objectStore } : {}) });
    const target = service as any;
    target.createRun = ({ runId, accountId, campaignId }: {runId:string;accountId:string;campaignId:string}) => {
      sessions.set(runId, { accountId, campaignId }); return { runId, accountId, campaignId, state: "active" };
    };
    target.lease = ({ runId, requestId, requestedCandidates, leaseDurationMs }: any) => {
      const owner = sessions.get(runId); if (!owner) throw new Error(`unknown local test session ${runId}`);
      const outcome = service.leaseOutcome({ ...owner, requestId, requestedCandidates, leaseDurationMs });
      return outcome.status === "leased" ? outcome.assignment : null;
    };
    target.listRunReceipts = (runId: string, options?: any) => {
      const owner = sessions.get(runId)!; return service.listAccountCampaignReceipts(owner.accountId, owner.campaignId, options);
    };
    target.pendingIngestionCount = (runId: string) => {
      const owner = sessions.get(runId)!; return service.pendingAccountCampaignIngestionCount(owner.accountId, owner.campaignId);
    };
    target.sweepExpiredRuns = (limit?: number) => service.sweepExpiredLeases(limit);
    return service;
  };
  let service = makeService();
  service.createCampaign({ campaignId: "campaign-1", length, evaluator: { semanticsRevision: "sem-v1", buildId: "native-v1" } });
  const accountId = 'account-1';
  const run = service.createRun({ runId: "run-1", accountId: accountId, campaignId: "campaign-1", candidateAllowance: allowance });
  const supervisors: ReplaySupervisor[] = [];
  const makeSupervisor = (target: LocalDomainService, options: { executablePath?: string; timeoutMs?: number; killGraceMs?: number; executionLeaseMs?: number; maintenanceIntervalMs?: number; ingestionBurst?: number; onError?: (error: unknown) => void } = {}) => {
    const supervisor = new ReplaySupervisor(target, { executablePath: options.executablePath ?? replayExecutable,
      timeoutMs: options.timeoutMs, killGraceMs: options.killGraceMs, executionLeaseMs: options.executionLeaseMs,
      maintenanceIntervalMs: options.maintenanceIntervalMs, ingestionBurst: options.ingestionBurst, onError: options.onError });
    supervisors.push(supervisor);
    return supervisor;
  };
  const supervisor = makeSupervisor(service);
  context.after(async () => {
    await Promise.all(supervisors.map(item => item.stop()));
    try { service.close(); } catch { /* closed during reopen case */ }
    await rm(directory, { recursive: true, force: true });
  });
  return {
    path,
    service: () => service,
    supervisor,
    makeSupervisor,
    run,
    replaceService: () => { service.close(); service = makeService(); return service; },
    advance: (milliseconds: number) => { now += milliseconds; },
  };
}

async function candidateInFirstRange(f: Awaited<ReturnType<typeof fixture>>, claimedScore = "0") {
  const service = f.service();
  const assignment = service.lease({ runId: "run-1", requestId: "candidate-first-range",
    requestedCandidates: CANDIDATE_RANGE_SIZE.toString(), leaseDurationMs: 60_000 });
  assert.ok(assignment);
  assert.equal(BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId), CANDIDATE_RANGE_SIZE);
  const candidateId = assignment.interval.startId;
  const result = {
    protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
    leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator, outcomes: { halted: CANDIDATE_RANGE_SIZE.toString(), cycled: "0", pruned: "0", errors: "0" },
    winnersByLength: { [effectiveProgramLength(BigInt(candidateId), assignment.length)]: {
      bestScore: claimedScore, winners: [{ id: candidateId }],
    } },
  };
  const receipt = service.submit({ submissionId: "submission-first-range", assignment, result });
  return { assignment, candidateId, result, receipt };
}

test("ingestion is idempotent and verified native replay publishes one exact best", async context => {
  const f = await fixture(context);
  const { candidateId } = await candidateInFirstRange(f);
  assert.equal(f.service().reportEvidence("submission-first-range").intervalReported, false);
  assert.equal(await f.supervisor.runOne(), "ingested");
  assert.equal(await f.supervisor.runOne(), "replayed");
  const evidence = f.service().reportEvidence("submission-first-range");
  assert.equal(evidence.intervalReported, true);
  assert.equal(evidence.assurance, "unselected");
  assert.deepEqual(evidence.winners, [{ candidateId, claimedScore: "0", replayState: "replayed", actualScore: "0" }]);
  const effectiveCandidateId = (BigInt(candidateId) >> 56n).toString();
  assert.deepEqual(f.service().verifiedBest("sem-v1", 2), { candidateId: effectiveCandidateId, score: "0" });
  assert.equal(f.service().pendingIngestionCount("run-1"), 0);
  assert.equal(f.service().pendingOutbox().length, 0);
  assert.equal(f.service().ingestOne("submission-first-range").winners.length, 1);
  assert.equal(f.service().pendingOutbox().length, 0);
});

test("hung, malformed, and oversized native frames defer replay without rejecting the candidate", async context => {
  const f = await fixture(context);
  const { candidateId } = await candidateInFirstRange(f);
  await f.supervisor.runOne();
  const directory = await mkdtemp(join(tmpdir(), "proposal18-bad-worker-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const workerPath = join(directory, "fake-replay-worker");
  const scripts = [
    { name: "hang", source: "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n", timeoutMs: 100 },
    { name: "malformed", source: "#!/usr/bin/env node\nprocess.stdout.write(Buffer.alloc(32));\n", timeoutMs: 2_000 },
    { name: "oversized", source: "#!/usr/bin/env node\nconst b=Buffer.alloc(32); b.write('P18R'); b.writeUInt32LE(1,4); b.writeUInt32LE(2,8); b.writeUInt32LE(33554433,28); process.stdout.write(b); setInterval(() => {}, 1000);\n", timeoutMs: 2_000 },
  ];
  for (const fixtureCase of scripts) {
    await writeFile(workerPath, fixtureCase.source);
    await chmod(workerPath, 0o755);
    const supervisor = f.makeSupervisor(f.service(), { executablePath: workerPath, timeoutMs: fixtureCase.timeoutMs,
      killGraceMs: 100, executionLeaseMs: 2_500 });
    await assert.rejects(supervisor.runOne());
    assert.deepEqual(f.service().reportEvidence("submission-first-range").winners,
      [{ candidateId, claimedScore: "0", replayState: "queued", actualScore: null }], fixtureCase.name);
    f.advance(60_000);
  }
});

test("native replay rejects a false claimed score without publishing a best", async context => {
  const f = await fixture(context);
  const { candidateId } = await candidateInFirstRange(f, "2");
  await f.supervisor.runOne();
  assert.equal(await f.supervisor.runOne(), "rejected");
  assert.deepEqual(f.service().reportEvidence("submission-first-range").winners,
    [{ candidateId, claimedScore: "2", replayState: "rejected", actualScore: "0" }]);
  assert.equal(f.service().verifiedBest("sem-v1", 16), undefined);
});

test("semantic replay identity deduplicates the same claimed candidate across reports", async context => {
  const f = await fixture(context);
  const service = f.service();
  service.createCampaign({ campaignId: "campaign-2", length: 16, evaluator: { semanticsRevision: "sem-v1", buildId: "native-v1" } });
  const accountId2 = 'account-2';
  service.createRun({ runId: "run-2", accountId: accountId2, campaignId: "campaign-2", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() });
  for (const runId of ["run-1", "run-2"]) {
    const assignment = service.lease({ runId, requestId: `lease-${runId}`,
      requestedCandidates: CANDIDATE_RANGE_SIZE.toString(), leaseDurationMs: 60_000 });
    assert.ok(assignment);
    const candidateId = assignment.interval.startId;
    const result = {
      protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
      leaseGeneration: assignment.lease.generation,
      evaluator: assignment.evaluator, outcomes: { halted: CANDIDATE_RANGE_SIZE.toString(), cycled: "0", pruned: "0", errors: "0" },
      winnersByLength: { [effectiveProgramLength(BigInt(candidateId), assignment.length)]: {
        bestScore: "0", winners: [{ id: candidateId }],
      } },
    };
    service.submit({ submissionId: `submission-${runId}`, assignment, result });
  }
  assert.equal(await f.supervisor.runOne(), "ingested");
  assert.equal(await f.supervisor.runOne(), "ingested");
  assert.equal(service.pendingOutbox().filter(item => item.kind === "replay-winner").length, 1);
  assert.equal(await f.supervisor.runOne(), "replayed");
  for (const runId of ["run-1", "run-2"]) {
    const [submission] = service.listRunReceipts(runId).items;
    assert.ok(submission);
    assert.equal(service.reportEvidence(submission.submissionId).winners.length, 1);
    assert.equal(service.reportEvidence(submission.submissionId).winners[0]?.replayState, "replayed");
  }
});

test("a later claim on a finished replay adds no delivery row after dispatched rows are cleaned up", async context => {
  const f = await fixture(context);
  const service = f.service();
  service.createCampaign({ campaignId: "campaign-2", length: 16, evaluator: { semanticsRevision: "sem-v1", buildId: "native-v1" } });
  service.createRun({ runId: "run-2", accountId: "account-2", campaignId: "campaign-2", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() });
  const submit = (runId: string) => {
    const assignment = service.lease({ runId, requestId: `lease-${runId}`, requestedCandidates: CANDIDATE_RANGE_SIZE.toString(), leaseDurationMs: 60_000 });
    assert.ok(assignment);
    const candidateId = assignment.interval.startId;
    service.submit({ submissionId: `submission-${runId}`, assignment, result: {
      protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
      leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
      outcomes: { halted: CANDIDATE_RANGE_SIZE.toString(), cycled: "0", pruned: "0", errors: "0" },
      winnersByLength: { [effectiveProgramLength(BigInt(candidateId), assignment.length)]: { bestScore: "0", winners: [{ id: candidateId }] } },
    } });
  };
  submit("run-1");
  assert.equal(await f.supervisor.runOne(), "ingested");
  assert.equal(await f.supervisor.runOne(), "replayed");
  // Dispatched outbox rows are deleted an hour after dispatch (Proposal 046).
  f.advance(2 * 60 * 60 * 1000);
  service.runStorageMaintenance();
  submit("run-2");
  assert.equal(await f.supervisor.runOne(), "ingested");
  assert.deepEqual(service.pendingOutbox(), [], "the second claim reuses the finished replay and needs no delivery");
  const [receipt] = service.listRunReceipts("run-2").items;
  assert.equal(service.reportEvidence(receipt!.submissionId).winners[0]?.replayState, "replayed");
});

test("an empty claimed winner set records the interval but leaves assurance unselected", async context => {
  const f = await fixture(context);
  const assignment = f.service().lease({ runId: "run-1", requestId: "empty",
    requestedCandidates: CANDIDATE_RANGE_SIZE.toString(), leaseDurationMs: 60_000 });
  assert.ok(assignment);
  const result = {
    protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
    leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator, outcomes: { halted: "0", cycled: "0", pruned: CANDIDATE_RANGE_SIZE.toString(), errors: "0" },
    winnersByLength: {},
  };
  f.service().submit({ submissionId: "empty-report", assignment, result });
  await f.supervisor.runOne();
  assert.deepEqual(f.service().reportEvidence("empty-report"), {
    submissionId: "empty-report", intervalReported: true, assurance: "unselected", winnerCount: 0, winners: [], winnersNextCursor: null,
  });
  assert.equal(await f.supervisor.runOne(), "idle");
});

test("healthy claims are not stolen; expired restart recovery preserves checkpoint and fences stale workers", async context => {
  const f = await fixture(context);
  await candidateInFirstRange(f);
  await f.supervisor.runOne();
  const oldWork = f.service().claimReplayOne(1_000);
  assert.ok(oldWork);
  assert.equal(f.service().recoverInterruptedReplays(), 0);
  assert.equal(f.service().claimReplayOne(), undefined);
  assert.equal(await f.makeSupervisor(f.service()).runOne(), "idle");
  const checkpoint = Buffer.from("trusted-versioned-checkpoint");
  assert.equal(f.service().recordReplaySlice(oldWork, { status: "pending", actualScore: "0", steps: "100", checkpoint }), "pending");
  const legacyWork = f.service().claimReplayOne(1_000);
  assert.ok(legacyWork);
  assert.deepEqual(await f.service().readReplayCheckpoint(legacyWork), checkpoint);
  const checkpointV2 = Buffer.from("immutable-object-checkpoint-v2");
  assert.equal(await f.service().recordReplaySliceDurable(legacyWork,
    { status: "pending", actualScore: "0", steps: "200", checkpoint: checkpointV2 }), "pending");
  const runningWork = f.service().claimReplayOne(1_000);
  assert.ok(runningWork);
  const reopened = f.replaceService();
  assert.equal(reopened.recoverInterruptedReplays(), 0);
  f.advance(1_001);
  assert.equal(reopened.recoverInterruptedReplays(), 1);
  assert.throws(() => reopened.recordReplaySlice(runningWork, { status: "halted", actualScore: "1", steps: "1" }), /stale/);
  const recovered = reopened.claimReplayOne(1_000);
  assert.ok(recovered);
  assert.equal(recovered.checkpoint, null);
  assert.ok(recovered.checkpointRef);
  assert.deepEqual(await reopened.readReplayCheckpoint(recovered), checkpointV2);
  assert.equal(reopened.retryReplay(runningWork), false);
  const staleRevision = { ...recovered, checkpointRevision: recovered.checkpointRevision - 1 };
  await assert.rejects(reopened.recordReplaySliceDurable(staleRevision,
    { status: "pending", actualScore: "0", steps: "300", checkpoint: Buffer.from("stale revision object") }), /stale/);
  assert.equal(reopened.recordReplaySlice(recovered, { status: "halted", actualScore: "0", steps: "1" }), "replayed");
});

test("failed object conversion leaves the legacy checkpoint authoritative", async context => {
  const objectStore = {
    async put(): Promise<never> { throw new Error("injected object-store failure"); },
    async read(): Promise<Uint8Array> { throw new Error("read should not be attempted"); },
  };
  const f = await fixture(context, 16, CANDIDATE_RANGE_SIZE.toString(), objectStore);
  await candidateInFirstRange(f);
  await f.supervisor.runOne();
  const first = f.service().claimReplayOne();
  assert.ok(first);
  const checkpoint = Buffer.from("trusted-legacy-checkpoint");
  f.service().recordReplaySlice(first, { status: "pending", actualScore: "0", steps: "100", checkpoint });
  const conversion = f.service().claimReplayOne();
  assert.ok(conversion);
  await assert.rejects(f.service().recordReplaySliceDurable(conversion,
    { status: "pending", actualScore: "0", steps: "200", checkpoint: Buffer.from("new checkpoint") }), /injected/);
  assert.equal(f.service().retryReplay(conversion), true);
  f.advance(250);
  const retry = f.service().claimReplayOne();
  assert.ok(retry);
  assert.equal(retry.checkpointRef, null);
  assert.deepEqual(await f.service().readReplayCheckpoint(retry), checkpoint);
});

test("checkpoint object written before an expired fenced commit stays unreferenced and prior BLOB survives", async context => {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-stale-object-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const storage = new FileObjectStore(join(directory, "objects"));
  let f: Awaited<ReturnType<typeof fixture>>;
  const store: ObjectStore = {
    async put(bytes) {
      const ref = await storage.put(bytes);
      f.advance(1_001);
      return ref;
    },
    read(ref) { return storage.read(ref); },
  };
  f = await fixture(context, 16, CANDIDATE_RANGE_SIZE.toString(), store);
  await candidateInFirstRange(f);
  await f.supervisor.runOne();
  const first = f.service().claimReplayOne(1_000);
  assert.ok(first);
  const trusted = Buffer.from("last trusted sqlite checkpoint");
  f.service().recordReplaySlice(first, { status: "pending", actualScore: "0", steps: "100", checkpoint: trusted });
  const stale = f.service().claimReplayOne(1_000);
  assert.ok(stale);
  await assert.rejects(f.service().recordReplaySliceDurable(stale,
    { status: "pending", actualScore: "0", steps: "200", checkpoint: Buffer.from("orphan object bytes") }), /stale/);
  assert.equal(f.service().recoverInterruptedReplays(), 1);
  const recovered = f.service().claimReplayOne();
  assert.ok(recovered);
  assert.equal(recovered.checkpointRef, null);
  assert.deepEqual(await f.service().readReplayCheckpoint(recovered), trusted);
});

test("healthy continuation slices do not increase infrastructure retry backoff", async context => {
  const f = await fixture(context);
  await candidateInFirstRange(f);
  await f.supervisor.runOne();
  const first = f.service().claimReplayOne();
  assert.ok(first);
  assert.equal(first.failureCount, 0);
  f.service().recordReplaySlice(first, { status: "pending", actualScore: "0", steps: "100", checkpoint: Buffer.from("cp1") });
  const continuation = f.service().claimReplayOne();
  assert.ok(continuation);
  assert.equal(continuation.attempts, first.attempts + 1);
  assert.equal(continuation.failureCount, 0);
  assert.equal(f.service().retryReplay(continuation), true);
  assert.equal(f.service().claimReplayOne(), undefined);
  f.advance(250);
  const retry = f.service().claimReplayOne();
  assert.ok(retry);
  assert.equal(retry.failureCount, 1);
  assert.equal(f.service().retryReplay(retry), true);
  assert.equal(f.service().claimReplayOne(), undefined);
  f.advance(499);
  assert.equal(f.service().claimReplayOne(), undefined);
  f.advance(1);
  assert.ok(f.service().claimReplayOne());
});

test("ingestion retry is durable and respects exponential not-before time", async context => {
  const f = await fixture(context);
  await candidateInFirstRange(f);
  const item = f.service().nextPendingIngestion();
  assert.ok(item);
  assert.equal(f.service().retryIngestion(item.outboxId, "temporary storage failure"), true);
  assert.equal(f.service().nextPendingIngestion(), undefined);
  f.replaceService();
  assert.equal(f.service().nextPendingIngestion(), undefined);
  f.advance(249);
  assert.equal(f.service().nextPendingIngestion(), undefined);
  f.advance(1);
  assert.deepEqual(f.service().nextPendingIngestion(), item);
});

test("replay claims follow durable ready order and a failed job yields to later work", async context => {
  const f = await fixture(context);
  await candidateInFirstRange(f);
  const service = f.service();
  service.createCampaign({ campaignId: "campaign-second-evaluator", length: 16,
    evaluator: { semanticsRevision: "sem-v2", buildId: "native-v2" } });
  const accountId = 'account-second-evaluator';
  service.createRun({ runId: "run-second-evaluator", accountId: accountId,
    campaignId: "campaign-second-evaluator", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() });
  const assignment = service.lease({ runId: "run-second-evaluator", requestId: "second-evaluator-range",
    requestedCandidates: CANDIDATE_RANGE_SIZE.toString(), leaseDurationMs: 60_000 });
  assert.ok(assignment);
  const candidateId = assignment.interval.startId;
  const result = { protocolVersion: 3 as const, kind: "unit-result" as const, jobId: assignment.jobId,
    campaignId: assignment.campaignId,
    leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
    outcomes: { halted: CANDIDATE_RANGE_SIZE.toString(), cycled: "0", pruned: "0", errors: "0" },
    winnersByLength: { [effectiveProgramLength(BigInt(candidateId), assignment.length)]: {
      bestScore: "0", winners: [{ id: candidateId }],
    } } };
  service.submit({ submissionId: "submission-second-evaluator", assignment, result });
  assert.equal(await f.supervisor.runOne(), "ingested");
  assert.equal(await f.supervisor.runOne(), "ingested");

  const first = service.claimReplayOne();
  assert.ok(first);
  assert.equal(first.semanticsRevision, "sem-v1");
  assert.equal(service.retryReplay(first), true);
  const second = service.claimReplayOne();
  assert.ok(second);
  assert.equal(second.semanticsRevision, "sem-v2");
});

test("ingestion bursts yield to ready replay work", async context => {
  const f = await fixture(context);
  await candidateInFirstRange(f);
  const service = f.service();
  for (let index = 0; index < 2; index++) {
    const accountId = `empty-account-${index}`;
    const runId = `empty-run-${index}`;
    service.createRun({ runId, accountId: accountId, campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() });
    const assignment = service.lease({ runId, requestId: `empty-lease-${index}`,
      requestedCandidates: CANDIDATE_RANGE_SIZE.toString(), leaseDurationMs: 60_000 });
    assert.ok(assignment);
    const result = { protocolVersion: 3 as const, kind: "unit-result" as const, jobId: assignment.jobId,
      campaignId: assignment.campaignId,
      leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
      outcomes: { halted: "0", cycled: "0", pruned: CANDIDATE_RANGE_SIZE.toString(), errors: "0" }, winnersByLength: {} };
    service.submit({ submissionId: `empty-submission-${index}`, assignment, result });
  }
  const scheduler = f.makeSupervisor(service, { ingestionBurst: 2 });
  assert.equal(await scheduler.runOne(), "ingested");
  assert.equal(await scheduler.runOne(), "ingested");
  assert.equal(await scheduler.runOne(), "replayed");
  assert.equal(service.pendingIngestionCount("empty-run-1"), 1);
  assert.equal(service.reportEvidence("submission-first-range").winners[0]?.replayState, "replayed");
});

test("maintenance timer progresses while a native replay child is awaiting output", async context => {
  const f = await fixture(context);
  await candidateInFirstRange(f);
  assert.equal(await f.supervisor.runOne(), "ingested");
  const service = f.service();
  const originalSweep = service.sweepExpiredLeases.bind(service);
  let sweeps = 0;
  service.sweepExpiredLeases = limit => { sweeps++; return originalSweep(limit); };
  const directory = await mkdtemp(join(tmpdir(), "proposal18-maintenance-worker-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const markerPath = join(directory, "child-started");
  const workerPath = join(directory, "hanging-worker");
  await writeFile(workerPath, `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "started"); setInterval(() => {}, 1000);\n`);
  await chmod(workerPath, 0o755);
  const scheduler = f.makeSupervisor(service, { executablePath: workerPath, timeoutMs: 5_000,
    killGraceMs: 100, executionLeaseMs: 6_000, maintenanceIntervalMs: 10, onError: () => {} });
  scheduler.start();
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    try {
      await import("node:fs/promises").then(fs => fs.access(markerPath));
      if (sweeps > 1) break;
    } catch { /* child has not started yet */ }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(sweeps > 1, "periodic maintenance ran while the child was still alive");
  await scheduler.stop();
});

test("native instruction budget is bounded and validated", () => {
  assert.throws(() => new ReplaySupervisor({} as LocalDomainService, {
    executablePath: replayExecutable, instructionBudget: 0x1_0000_0000,
  }), /instructionBudget must fit uint32/);
  const invalid = spawnSync(replayExecutable, ["1", "8", "0"], { input: Buffer.alloc(0) });
  assert.equal(invalid.status, 2);
});
