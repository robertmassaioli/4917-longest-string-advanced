import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CANDIDATE_RANGE_SIZE, UINT64_EXCLUSIVE_END, type AssignedInterval } from "../../../../shared/domain.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";

const RANGE = CANDIDATE_RANGE_SIZE;
const ranges = (count: number) => (RANGE * BigInt(count)).toString();

interface Harness {
  directory: string;
  databasePath: string;
  services: LocalDomainService[];
  now: { value: number };
  makeService(): LocalDomainService;
}

async function harness(context: TestContext): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-local-"));
  const now = { value: 1_800_000_000_000 };
  let id = 0;
  const services: LocalDomainService[] = [];
  const databasePath = join(directory, "campaign.sqlite");
  const makeService = () => {
    const service = new LocalDomainService(databasePath, {
      clock: () => now.value,
      idFactory: () => `generated-${++id}`,
    });
    services.push(service);
    return service;
  };
  context.after(() => {
    for (const service of services) {
      try { service.close(); } catch { /* already closed during reopen coverage */ }
    }
    return rm(directory, { recursive: true, force: true });
  });
  return { directory, databasePath, services, now, makeService };
}

function setup(service: LocalDomainService, allowance = ranges(1)) {
  service.createCampaign({
    campaignId: "campaign-1",
    length: 16,
    evaluator: { semanticsRevision: "machine-1", buildId: "build-1" },
  });
  const accountId = 'account-1';
  const run = service.createRun({ runId: "run-1", accountId: accountId, campaignId: "campaign-1", candidateAllowance: allowance });
  return { accountId: accountId, run };
}

function leaseInput(runId: string, requestId: string, requestedRanges = 1, leaseDurationMs = 60_000) {
  return { runId, requestId, requestedCandidates: RANGE.toString(), requestedRanges, leaseDurationMs };
}

function leaseMany(service: LocalDomainService, runId: string, requestId: string, count: number, leaseDurationMs = 60_000): AssignedInterval[] {
  const outcome = service.leaseOutcome(leaseInput(runId, requestId, count, leaseDurationMs));
  assert.equal(outcome.status, "leased");
  if (outcome.status !== "leased") return [];
  assert.equal(outcome.assignments?.length, count);
  return outcome.assignments ?? [outcome.assignment];
}

function reportFor(assignment: AssignedInterval) {
  const width = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
  return {
    protocolVersion: 3,
    kind: "unit-result",
    jobId: assignment.jobId,
    campaignId: assignment.campaignId,
    runId: assignment.runId,
    leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator,
    outcomes: { halted: "0", cycled: width.toString(), pruned: "0", errors: "0" },
    winnersByLength: {},
  };
}

test("run creation is inert and one lease always covers a complete nine-nibble range", async context => {
  const h = await harness(context);
  const service = h.makeService();
  const { accountId, run } = setup(service, ranges(2));
  assert.equal(run.state, "created");
  assert.equal(run.allocatedCandidates, "0");
  assert.deepEqual(service.getRun("run-1"), run);

  const uncapped = service.createRun({ runId: "run-uncapped", accountId: accountId, campaignId: "campaign-1" });
  assert.equal(uncapped.candidateAllowance, UINT64_EXCLUSIVE_END.toString());
  assert.deepEqual(uncapped.stopCondition, { kind: "manual" });

  const assignment = service.lease(leaseInput("run-1", "lease-1"));
  assert.ok(assignment);
  assert.equal(BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId), RANGE);
  assert.equal(service.getRun("run-1")?.allocatedCandidates, RANGE.toString());
  const second = service.lease(leaseInput("run-1", "lease-2"));
  assert.ok(second);
  assert.equal(BigInt(second.interval.endId) - BigInt(second.interval.startId), RANGE);
  assert.equal(service.getRun("run-1")?.allocatedCandidates, ranges(2));
  assert.equal(service.leaseOutcome(leaseInput("run-1", "lease-3")).status, "waiting");
});

test("certified suffixes are derived from the cursor and leave no per-range rows", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service);

  // The entry-HALT proof skips the first 1/16 of the space; the silent-opcode
  // proof then skips the 0x10.. byte family. The next unsupported family runs.
  const assignment = service.lease(leaseInput("run-1", "after-certified-skips"));
  assert.ok(assignment);
  const firstOrdinaryRange = 17n << 56n;
  assert.equal(BigInt(assignment.interval.startId), firstOrdinaryRange);
  assert.equal(BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId), RANGE);
  assert.equal(service.getRun("run-1")?.allocatedCandidates, RANGE.toString());
  const db = new Database(h.databasePath);
  assert.equal(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table'
    AND name = 'certified_suffix_ranges'`).get(), undefined);
  db.close();
});

test("startup retires legacy certificate rows only after cursor validation", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service);
  service.close();

  const legacy = new Database(h.databasePath);
  legacy.exec(`CREATE TABLE certified_suffix_ranges (
    campaign_id TEXT NOT NULL, start_id TEXT NOT NULL, end_id TEXT NOT NULL,
    representative_id TEXT NOT NULL, candidate_count TEXT NOT NULL, proof_id TEXT NOT NULL,
    outcome TEXT NOT NULL, score TEXT NOT NULL, recorded_at_ms INTEGER NOT NULL,
    PRIMARY KEY (campaign_id, start_id)
  )`);
  legacy.prepare("UPDATE campaigns SET next_id = ? WHERE campaign_id = ?").run("1152921504606846976", "campaign-1");
  legacy.prepare(`INSERT INTO certified_suffix_ranges VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run("campaign-1", "0", "1152921504606846976", "0", "1152921504606846976",
      "entry-halt-pattern-sound-v1", "halted", "0", 1);
  legacy.close();

  const migrated = h.makeService();
  const db = new Database(h.databasePath);
  assert.equal(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table'
    AND name = 'certified_suffix_ranges'`).get(), undefined);
  db.close();
  assert.equal(migrated.getRun("run-1")?.allocatedCandidates, "0");
});

test("stable request IDs return the same lease across connections and new requests do not overlap", async context => {
  const h = await harness(context);
  const first = h.makeService();
  setup(first, ranges(2));
  const second = h.makeService();
  const input = leaseInput("run-1", "same-request");
  const a = first.lease(input);
  assert.ok(a);
  h.now.value += 1;
  assert.deepEqual(second.lease(input), a);

  const b = second.lease({ ...input, requestId: "next-request" });
  assert.ok(b);
  const intervals = [a, b].map(item => [BigInt(item.interval.startId), BigInt(item.interval.endId)] as const)
    .sort((left, right) => left[0] < right[0] ? -1 : 1);
  assert.equal(intervals[0]![1] <= intervals[1]![0], true);
  assert.ok(intervals.every(([start, end]) => end - start === RANGE));
  assert.equal(first.getRun("run-1")?.allocatedCandidates, ranges(2));
});

test("expired lease reissue increments generation and rejects the stale generation", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service);
  const oldAssignment = service.lease(leaseInput("run-1", "first", 1, 5));
  assert.ok(oldAssignment);
  h.now.value += 6;
  const staleResult = reportFor(oldAssignment);
  assert.throws(() => service.submit({ submissionId: "expired-before-reclaim", assignment: oldAssignment,
    result: staleResult }), /expired/);

  assert.equal(service.sweepExpiredRuns(), 1);
  const newAssignment = service.lease(leaseInput("run-1", "retry"));
  assert.ok(newAssignment);
  assert.notEqual(newAssignment.jobId, oldAssignment.jobId);
  assert.deepEqual(newAssignment.interval, oldAssignment.interval);
  assert.ok(BigInt(newAssignment.lease.generation) > BigInt(oldAssignment.lease.generation));
  assert.throws(() => service.submit({ submissionId: "stale-submission", assignment: oldAssignment,
    result: staleResult }), /stale/);
  assert.deepEqual(service.leaseOutcome(leaseInput("run-1", "first", 1, 5)), { status: "waiting" });
});

test("a batch reserves complete disjoint ranges and respects the run allowance", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, ranges(10));
  const assignments = leaseMany(service, "run-1", "batch", 10);
  assert.equal(assignments.length, 10);
  const intervals = assignments.map(item => [BigInt(item.interval.startId), BigInt(item.interval.endId)] as const)
    .sort((left, right) => left[0] < right[0] ? -1 : 1);
  assert.ok(intervals.every(([start, end]) => end - start === RANGE));
  for (let index = 1; index < intervals.length; index += 1) {
    assert.ok(intervals[index - 1]![1] <= intervals[index]![0], "candidate ranges must never overlap");
  }
  assert.equal(service.runStatus("run-1").outstandingLeases.length, 10);
  assert.equal(service.runStatus("run-1").outstandingCandidates, ranges(10));
  assert.equal(service.leaseOutcome(leaseInput("run-1", "over-allowance")).status, "waiting");
});

test("stopping a run returns its unsubmitted ranges for later assignment", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, ranges(10));
  const original = leaseMany(service, "run-1", "before-stop", 10);
  const stopped = service.stopRun("run-1");
  assert.equal(stopped.state, "stopped");
  assert.equal(service.getRun("run-1")?.allocatedCandidates, "0");
  assert.equal(service.runStatus("run-1").outstandingLeases.length, 0);

  const retryRun = service.createRun({ runId: "retry-after-stop", accountId: "account-1", campaignId: "campaign-1", candidateAllowance: ranges(10) });
  assert.equal(retryRun.allocatedCandidates, "0");
  const reclaimed = leaseMany(service, "retry-after-stop", "reclaim", 10);
  const originalIds = new Set(original.map(item => item.interval.startId));
  assert.deepEqual(new Set(reclaimed.map(item => item.interval.startId)), originalIds);
  assert.equal(new Set(reclaimed.map(item => item.interval.startId)).size, 10);
});

test("deadline expiry returns outstanding ranges and blocks later leases", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, ranges(10));
  h.now.value += 10;
  const expired = service.createRun({ runId: "timed-run", accountId: "account-1", campaignId: "campaign-1", candidateAllowance: ranges(10),
    stopCondition: { kind: "deadline", deadlineAt: new Date(h.now.value + 5).toISOString() } });
  assert.equal(expired.state, "created");
  leaseMany(service, "timed-run", "timed-work", 10);
  h.now.value += 5;
  assert.equal(service.getRun("timed-run")?.state, "expired");
  assert.equal(service.leaseOutcome(leaseInput("timed-run", "late")).status, "expired");
  service.sweepExpiredRuns(16);
  assert.equal(service.getRun("timed-run")?.allocatedCandidates, "0");
  assert.equal(service.runStatus("timed-run").outstandingLeases.length, 0);
});

test("pause retains outstanding work and request IDs are gated by run state", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, ranges(2));
  const input = leaseInput("run-1", "pause-stable");
  const assignment = service.lease(input);
  assert.ok(assignment);
  assert.equal(service.pauseRun("run-1").state, "paused");
  assert.deepEqual(service.leaseOutcome(input), { status: "paused" });
  assert.equal(service.runStatus("run-1").outstandingCandidates, RANGE.toString());
  assert.equal(service.resumeRun("run-1").state, "active");
  assert.deepEqual(service.lease(input), assignment);
  assert.equal(service.getRun("run-1")?.allocatedCandidates, RANGE.toString());
});

test("stopping preserves received work and fences reassignment of unsubmitted work", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service, ranges(2));
  const old = service.lease(leaseInput("run-1", "stopped-work"));
  const received = service.lease(leaseInput("run-1", "received-work"));
  assert.ok(old && received);
  const receivedResult = reportFor(received);
  const receipt = service.submit({ submissionId: "received-before-stop", assignment: received,
    result: receivedResult });
  const stopped = service.stopRun("run-1");
  assert.equal(stopped.state, "stopped");
  assert.equal(service.getRun("run-1")?.allocatedCandidates, RANGE.toString());
  assert.equal(service.getReceipt("received-before-stop")?.submissionId, receipt.submissionId);
  assert.equal(service.runStatus("run-1").submittedCandidates, RANGE.toString());
  assert.deepEqual({ units: service.runStatus("run-1").outstandingUnits,
    candidates: service.runStatus("run-1").outstandingCandidates }, { units: 0, candidates: "0" });
  assert.equal(service.ingestOne("received-before-stop").intervalReported, true);
  assert.deepEqual(service.leaseOutcome(leaseInput("run-1", "another")), { status: "stopped" });

  const accountId = 'account-2';
  service.createRun({ runId: "run-2", accountId: accountId, campaignId: "campaign-1", candidateAllowance: RANGE.toString() });
  const reassigned = service.lease(leaseInput("run-2", "reassigned"));
  assert.ok(reassigned);
  assert.deepEqual(reassigned.interval, old.interval);
  assert.notEqual(reassigned.jobId, old.jobId);
  assert.ok(BigInt(reassigned.lease.generation) > BigInt(old.lease.generation));
  const stale = reportFor(old);
  assert.throws(() => service.submit({ submissionId: "stale-after-stop", assignment: old, result: stale }), /stopped|stale/);
});

test("duration expiry returns unfinished work and blocks idempotent leases", async context => {
  const h = await harness(context);
  const service = h.makeService();
  service.createCampaign({ campaignId: "campaign-1", length: 16, evaluator: { semanticsRevision: "machine-1", buildId: "build-1" } });
  const accountId = 'account-1';
  service.createRun({ runId: "run-1", accountId: accountId, campaignId: "campaign-1", candidateAllowance: RANGE.toString(),
    stopCondition: { kind: "duration", durationMs: 10 } });
  const old = service.lease(leaseInput("run-1", "expiring"));
  assert.ok(old);
  h.now.value += 10;
  assert.equal(service.getRun("run-1")?.state, "expired");
  assert.equal(service.getRun("run-1")?.allocatedCandidates, "0");
  assert.deepEqual(service.leaseOutcome(leaseInput("run-1", "expiring")), { status: "expired" });
  const accountId2 = 'account-2';
  service.createRun({ runId: "run-2", accountId: accountId2, campaignId: "campaign-1", candidateAllowance: RANGE.toString() });
  const reassigned = service.lease(leaseInput("run-2", "after-expiry"));
  assert.ok(reassigned);
  assert.deepEqual(reassigned.interval, old.interval);
  assert.ok(BigInt(reassigned.lease.generation) > BigInt(old.lease.generation));
});

test("a count-limited run completes after its assigned range is received", async context => {
  const h = await harness(context);
  const service = h.makeService();
  service.createCampaign({ campaignId: "campaign-1", length: 16, evaluator: { semanticsRevision: "machine-1", buildId: "build-1" } });
  const accountId = 'account-1';
  service.createRun({ runId: "run-1", accountId: accountId, campaignId: "campaign-1", candidateAllowance: RANGE.toString(),
    stopCondition: { kind: "count" } });
  const assignment = service.lease(leaseInput("run-1", "last-count"));
  assert.ok(assignment);
  assert.equal(service.getRun("run-1")?.state, "active");
  const result = reportFor(assignment);
  service.submit({ submissionId: "count-complete", assignment, result });
  assert.equal(service.getRun("run-1")?.state, "completed");
  assert.equal(service.leaseOutcome(leaseInput("run-1", "next" )).status, "exhausted");
});

test("submission is idempotent by ID and conflicting content is rejected", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service);
  const assignment = service.lease(leaseInput("run-1", "lease"));
  assert.ok(assignment);
  const result = reportFor(assignment);
  const input = { submissionId: "submission-1", assignment, result };
  const first = service.submit(input);
  assert.equal(first.state, "received");
  assert.equal(first.validation, "pending");
  assert.deepEqual(service.submit(input), first);
  assert.equal(service.pendingOutbox().length, 1);

  const conflictingResult = { ...result, outcomes: { halted: "1", cycled: (RANGE - 1n).toString(), pruned: "0", errors: "0" },
    winnersByLength: { "16": { bestScore: "0", winners: [{ id: (BigInt(assignment.interval.startId) + 1n).toString() }] } } };
  assert.throws(() => service.submit({ ...input, result: conflictingResult }), /conflicting/);
  assert.equal(service.pendingOutbox().length, 1);
});

test("receipt and ingestion outbox survive closing and reopening SQLite", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service);
  const assignment = service.lease(leaseInput("run-1", "lease"));
  assert.ok(assignment);
  const result = reportFor(assignment);
  const receipt = service.submit({ submissionId: "durable-submission", assignment, result });
  service.close();

  const reopened = h.makeService();
  assert.deepEqual(reopened.getReceipt("durable-submission"), receipt);
  assert.deepEqual(reopened.pendingOutbox(), [{ outboxId: "ingest:durable-submission", kind: "ingest-submission",
    payload: { submissionId: "durable-submission", jobId: assignment.jobId } }]);
});

test("the final length-16 range ends exactly at the exclusive 2^64 boundary", async context => {
  const h = await harness(context);
  const service = h.makeService();
  setup(service);
  service.close();
  const db = new Database(h.databasePath);
  db.prepare("UPDATE campaigns SET next_id = ? WHERE campaign_id = ?")
    .run((UINT64_EXCLUSIVE_END - RANGE).toString(), "campaign-1");
  db.prepare("UPDATE runs SET candidate_allowance = ? WHERE run_id = ?")
    .run(RANGE.toString(), "run-1");
  db.close();
  const reopened = h.makeService();
  const assignment = reopened.lease(leaseInput("run-1", "final-range"));
  assert.ok(assignment);
  assert.deepEqual(assignment.interval, { startId: (UINT64_EXCLUSIVE_END - RANGE).toString(), endId: UINT64_EXCLUSIVE_END.toString() });
  assert.equal(reopened.getRun("run-1")?.allocatedCandidates, RANGE.toString());
});

test("startup deletes legacy guest-owned runs and dependent records without preserving guest schema", async context => {
  const f = await harness(context);
  const legacy = new Database(f.databasePath);
  legacy.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE guests (guest_id TEXT PRIMARY KEY);
    CREATE TABLE guest_sessions (token_hash TEXT PRIMARY KEY, guest_id TEXT REFERENCES guests(guest_id));
    CREATE TABLE runs (run_id TEXT PRIMARY KEY, guest_id TEXT NOT NULL REFERENCES guests(guest_id));
    CREATE TABLE jobs (job_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(run_id));
    CREATE TABLE job_events (event_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(job_id));
    INSERT INTO guests VALUES ('legacy-guest');
    INSERT INTO guest_sessions VALUES ('legacy-token-hash', 'legacy-guest');
    INSERT INTO runs VALUES ('legacy-run', 'legacy-guest');
    INSERT INTO jobs VALUES ('legacy-job', 'legacy-run');
    INSERT INTO job_events VALUES ('legacy-event', 'legacy-job');`);
  legacy.close();

  const service = f.makeService();
  const inspect = new Database(f.databasePath, { readonly: true });
  try {
    const tables = new Set((inspect.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{name:string}>).map(row => row.name));
    assert.equal(tables.has("guests"), false);
    assert.equal(tables.has("guest_sessions"), false);
    assert.equal(tables.has("job_events"), false, "dependent guest work is discarded with guest runs");
    assert.equal((inspect.pragma("table_info(runs)") as Array<{name:string}>).some(column => column.name === "guest_id"), false);
    assert.equal((inspect.pragma("table_info(runs)") as Array<{name:string}>).some(column => column.name === "account_id"), true);
    assert.equal(inspect.prepare("SELECT count(*) AS count FROM runs").get().count, 0);
    assert.equal(inspect.prepare("SELECT count(*) AS count FROM jobs").get().count, 0);
  } finally { inspect.close(); service.close(); }
});

test("counter migration backfills existing reservations without revoking their leases", async context => {
  const f = await harness(context);
  const service = f.makeService();
  service.createCampaign({ campaignId: "campaign-1", length: 16, evaluator: { semanticsRevision: "sem-1", buildId: "build-1" } });
  const accountId = 'account-migration';
  service.createRun({ runId: "run-migration", accountId: accountId, campaignId: "campaign-1", candidateAllowance: ranges(2) });
  const request = leaseInput("run-migration", "pre-migration-lease");
  const original = service.lease(request);
  assert.ok(original);
  assert.equal(service.runStatus("run-migration").outstandingCandidates, RANGE.toString());
  service.close();

  const legacyDatabase = new Database(f.databasePath);
  legacyDatabase.exec("ALTER TABLE run_lifecycle DROP COLUMN outstanding_candidates; ALTER TABLE run_lifecycle DROP COLUMN outstanding_units;");
  legacyDatabase.close();

  const migrated = f.makeService();
  assert.deepEqual(migrated.runStatus("run-migration").outstandingLeases.map(item => item.jobId), [original.jobId]);
  assert.equal(migrated.runStatus("run-migration").outstandingUnits, 1);
  assert.equal(migrated.runStatus("run-migration").outstandingCandidates, RANGE.toString());
  assert.deepEqual(migrated.lease(request), original);
});
