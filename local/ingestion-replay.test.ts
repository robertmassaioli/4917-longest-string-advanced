import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { type AssignedInterval } from "../shared/domain.ts";
import { hashUnitResult, LocalDomainService } from "./local-service.ts";
import { ReplaySupervisor } from "./replay-supervisor.ts";

const replayExecutable = resolve(dirname(fileURLToPath(import.meta.url)), "../build/native-proposal18/4917-replay-worker");

async function fixture(context: test.TestContext, length = 1, allowance = "9") {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-replay-"));
  const path = join(directory, "campaign.sqlite");
  let id = 0;
  const makeService = () => new LocalDomainService(path, {
    clock: () => 1_800_000_000_000,
    idFactory: () => `replay-id-${++id}`,
  });
  let service = makeService();
  service.createCampaign({ campaignId: "campaign-1", length, evaluator: { semanticsRevision: "sem-v1", buildId: "native-v1" } });
  const guest = service.createGuest("guest-1");
  const run = service.createRun({ runId: "run-1", guestId: guest.guestId, campaignId: "campaign-1", candidateAllowance: allowance });
  const supervisors: ReplaySupervisor[] = [];
  const makeSupervisor = (target: LocalDomainService) => {
    const supervisor = new ReplaySupervisor(target, { executablePath: replayExecutable });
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
  };
}

async function candidateEight(f: Awaited<ReturnType<typeof fixture>>, claimedScore = "1") {
  const service = f.service();
  service.lease({ runId: "run-1", requestId: "skip-first-eight", requestedCandidates: "8", leaseDurationMs: 60_000 });
  const assignment = service.lease({ runId: "run-1", requestId: "candidate-eight", requestedCandidates: "1", leaseDurationMs: 60_000 });
  assert.ok(assignment);
  assert.deepEqual(assignment.interval, { startId: "8", endId: "9" });
  const result = {
    protocolVersion: 1, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
    runId: assignment.runId, length: 1, interval: assignment.interval, leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator, outcomes: { halted: "1", cycled: "0", pruned: "0", errors: "0" },
    bestScore: claimedScore, winners: [{ id: "8", score: claimedScore }],
  };
  const receipt = service.submit({ submissionId: "submission-8", assignment, result,
    contentHash: hashUnitResult(result, assignment) });
  return { assignment, result, receipt };
}

test("ingestion is idempotent and verified native replay publishes one exact best", async context => {
  const f = await fixture(context);
  await candidateEight(f);
  assert.equal(f.service().reportEvidence("submission-8").intervalReported, false);
  assert.equal(await f.supervisor.runOne(), "ingested");
  assert.equal(await f.supervisor.runOne(), "replayed");
  const evidence = f.service().reportEvidence("submission-8");
  assert.equal(evidence.intervalReported, true);
  assert.equal(evidence.assurance, "unselected");
  assert.deepEqual(evidence.winners, [{ candidateId: "8", claimedScore: "1", replayState: "replayed", actualScore: "1" }]);
  assert.deepEqual(f.service().verifiedBest("sem-v1", 1), { candidateId: "8", score: "1" });
  assert.equal(f.service().pendingIngestionCount("run-1"), 0);
  assert.equal(f.service().pendingOutbox().length, 0);
  assert.equal(f.service().ingestOne("submission-8").winners.length, 1);
  assert.equal(f.service().pendingOutbox().length, 0);
});

test("native replay rejects a false claimed score without publishing a best", async context => {
  const f = await fixture(context);
  await candidateEight(f, "2");
  await f.supervisor.runOne();
  assert.equal(await f.supervisor.runOne(), "rejected");
  assert.deepEqual(f.service().reportEvidence("submission-8").winners,
    [{ candidateId: "8", claimedScore: "2", replayState: "rejected", actualScore: "1" }]);
  assert.equal(f.service().verifiedBest("sem-v1", 1), undefined);
});

test("semantic replay identity deduplicates the same claimed candidate across reports", async context => {
  const f = await fixture(context);
  const service = f.service();
  service.createCampaign({ campaignId: "campaign-2", length: 1, evaluator: { semanticsRevision: "sem-v1", buildId: "native-v1" } });
  const guest2 = service.createGuest("guest-2");
  service.createRun({ runId: "run-2", guestId: guest2.guestId, campaignId: "campaign-2", candidateAllowance: "1" });
  for (const runId of ["run-1", "run-2"]) {
    const assignment = service.lease({ runId, requestId: `lease-${runId}`, requestedCandidates: "1", leaseDurationMs: 60_000 });
    assert.ok(assignment);
    const result = {
      protocolVersion: 1, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
      runId, length: 1, interval: assignment.interval, leaseGeneration: assignment.lease.generation,
      evaluator: assignment.evaluator, outcomes: { halted: "1", cycled: "0", pruned: "0", errors: "0" },
      bestScore: "1", winners: [{ id: "0", score: "1" }],
    };
    service.submit({ submissionId: `submission-${runId}`, assignment, result,
      contentHash: hashUnitResult(result, assignment) });
  }
  assert.equal(await f.supervisor.runOne(), "ingested");
  assert.equal(await f.supervisor.runOne(), "ingested");
  assert.equal(service.pendingOutbox().filter(item => item.kind === "replay-winner").length, 1);
  assert.equal(await f.supervisor.runOne(), "rejected");
  for (const runId of ["run-1", "run-2"]) {
    const [submission] = service.listRunReceipts(runId);
    assert.ok(submission);
    assert.equal(service.reportEvidence(submission.submissionId).winners.length, 1);
    assert.equal(service.reportEvidence(submission.submissionId).winners[0]?.replayState, "rejected");
  }
});

test("an empty claimed winner set records the interval but leaves assurance unselected", async context => {
  const f = await fixture(context);
  const assignment = f.service().lease({ runId: "run-1", requestId: "empty", requestedCandidates: "1", leaseDurationMs: 60_000 });
  assert.ok(assignment);
  const result = {
    protocolVersion: 1, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
    runId: assignment.runId, length: 1, interval: assignment.interval, leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator, outcomes: { halted: "0", cycled: "0", pruned: "1", errors: "0" },
    bestScore: null, winners: [],
  };
  f.service().submit({ submissionId: "empty-report", assignment, result,
    contentHash: hashUnitResult(result, assignment) });
  await f.supervisor.runOne();
  assert.deepEqual(f.service().reportEvidence("empty-report"), {
    submissionId: "empty-report", intervalReported: true, assurance: "unselected", winners: [],
  });
  assert.equal(await f.supervisor.runOne(), "idle");
});

test("restart fences a claimed replay generation and recovers its durable job", async context => {
  const f = await fixture(context);
  await candidateEight(f);
  await f.supervisor.runOne();
  const oldWork = f.service().claimReplayOne();
  assert.ok(oldWork);
  const reopened = f.replaceService();
  assert.equal(reopened.recoverInterruptedReplays(), 1);
  assert.throws(() => reopened.recordReplaySlice(oldWork, { status: "halted", actualScore: "1", steps: "1" }), /stale/);
  assert.equal(await f.makeSupervisor(reopened).runOne(), "replayed");
});
