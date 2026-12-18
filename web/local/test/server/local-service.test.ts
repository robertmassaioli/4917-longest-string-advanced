import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CANDIDATE_RANGE_SIZE, effectiveProgramLength, UINT64_EXCLUSIVE_END, type AssignedInterval } from "../../../../shared/domain.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";

const RANGE = CANDIDATE_RANGE_SIZE;
const ranges = (count: number) => (RANGE * BigInt(count)).toString();

interface Harness {
  databasePath: string;
  services: LocalDomainService[];
  now: { value: number };
  makeService(options?: { preparedCandidateRangesOnly?: boolean }): LocalDomainService;
}

async function harness(context: TestContext): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-local-"));
  const now = { value: 1_800_000_000_000 };
  let id = 0;
  const services: LocalDomainService[] = [];
  const databasePath = join(directory, "campaign.sqlite");
  const makeService = (options: { preparedCandidateRangesOnly?: boolean } = {}) => {
    const service = new LocalDomainService(databasePath, { clock: () => now.value, idFactory: () => `generated-${++id}`, ...options });
    services.push(service);
    return service;
  };
  context.after(() => {
    for (const service of services) { try { service.close(); } catch { /* already closed during reopen coverage */ } }
    return rm(directory, { recursive: true, force: true });
  });
  return { databasePath, services, now, makeService };
}

function setup(service: LocalDomainService, campaignId = "campaign-1") {
  service.createCampaign({ campaignId, length: 16, evaluator: { semanticsRevision: "machine-1", buildId: "build-1" } });
}
function lease(service: LocalDomainService, accountId: string, campaignId: string, requestId: string, requestedRanges = 1,
  leaseDurationMs = 86_400_000) {
  return service.requestCandidateRanges({ accountId, campaignId, requestId, requestedRanges,
    ...(leaseDurationMs === 86_400_000 ? {} : {}) });
}
function reportFor(assignment: AssignedInterval) {
  const width = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
  return { protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
    leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
    outcomes: { halted: "0", cycled: width.toString(), pruned: "0", errors: "0" }, winnersByLength: {} };
}

 test("campaign allocation assigns complete ranges with account-scoped request IDs", async context => {
  const h = await harness(context), first = h.makeService();
  setup(first);
  const second = h.makeService();
  const input = { accountId: "account-a", campaignId: "campaign-1", requestId: "same-request", requestedRanges: 1 };
  const a = first.requestCandidateRanges(input);
  assert.equal(a.status, "leased");
  assert.deepEqual(second.requestCandidateRanges(input), a, "a retry across connections returns the original live assignment");
  if (a.status !== "leased") return;
  assert.equal(BigInt(a.assignment.interval.endId) - BigInt(a.assignment.interval.startId), RANGE);
  const otherAccount = second.requestCandidateRanges({ ...input, accountId: "account-b" });
  assert.equal(otherAccount.status, "leased");
  if (otherAccount.status === "leased") assert.notEqual(otherAccount.assignment.jobId, a.assignment.jobId);
  assert.equal(second.accountCampaignStatus("account-a", "campaign-1").outstandingCandidates, ranges(1));
  const db = new Database(h.databasePath);
  const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{name:string}>).map(row => row.name));
  assert.equal(tables.has("runs"), false);
  assert.equal(tables.has("run_lifecycle"), false);
  db.close();
});

test("background screening generalizes untouched suffixes and only leases prepared ranges", async context => {
  const h = await harness(context), service = h.makeService({ preparedCandidateRangesOnly: true }); setup(service);
  const input = { accountId: "account-a", campaignId: "campaign-1", requestId: "before-ready", requestedRanges: 1 };
  assert.deepEqual(service.requestCandidateRanges(input), { status: "waiting" }, "request path does not screen virgin work");
  const generalized = service.claimCandidateScreening("campaign-1");
  assert.ok(generalized);
  const firstUncertifiedRange = (0x1100000n * RANGE).toString();
  assert.equal(generalized.rangeStart, firstUncertifiedRange, "checked trivial prefix certificates are skipped before WASM screening");
  assert.equal(service.completeCandidateScreening({ claimId: generalized.claimId, termination: "halted", outputCharacters: "0", steps: "1",
    accessMask: 0x7f, outputOperandMask: 0, latencyMs: 3 }), "generalized");
  assert.ok(BigInt(service.readyRangeInventory("campaign-1").generalizedCandidates) >= RANGE,
    "the full range is included in compact generalized coverage accounting");
  const coverage = service.generalizedCoveragePage("campaign-1");
  const screened = coverage.items.find(item => item.proofId === "wasm-access-trace-suffix-untouched-v1");
  assert.ok(screened);
  const length2 = screened.families.find(family => family.effectiveLength === 2);
  const length8 = screened.families.find(family => family.effectiveLength === 8);
  assert.equal(length2?.candidateCount, "1");
  assert.equal(length2?.firstCandidateId, "17");
  assert.equal(length8?.candidateCount, "15");
  assert.deepEqual(service.generalizedFamilyCandidates({ campaignId: "campaign-1", coverageId: screened.coverageId,
    effectiveLength: 8, limit: 2 }), ["285212673", "285212674"]);

  const clientWork = service.claimCandidateScreening("campaign-1");
  assert.ok(clientWork);
  assert.equal(clientWork.rangeStart, (BigInt(firstUncertifiedRange) + RANGE).toString());
  assert.equal(service.completeCandidateScreening({ claimId: clientWork.claimId, termination: "halted", outputCharacters: "2", steps: "4",
    accessMask: 1 << 7, outputOperandMask: 0, latencyMs: 4 }), "ready");
  const assignment = service.requestCandidateRanges(input);
  assert.equal(assignment.status, "leased");
  if (assignment.status === "leased") assert.equal(assignment.assignment.interval.startId, (BigInt(firstUncertifiedRange) + RANGE).toString());

  const winningFamily = service.claimCandidateScreening("campaign-1");
  assert.ok(winningFamily);
  assert.equal(winningFamily.rangeStart, (BigInt(firstUncertifiedRange) + 2n * RANGE).toString());
  service.completeCandidateScreening({ claimId: winningFamily.claimId, termination: "halted", outputCharacters: "16", steps: "20",
    accessMask: 0x7f, outputOperandMask: 0, latencyMs: 5 });
  assert.equal(service.verifiedBest("machine-1", 7)?.score, "16");
  assert.equal(service.verifiedBest("machine-1", 8)?.score, "16");
  assert.equal(service.verifiedBest("machine-1", 16)?.score, "16");
});

test("screening failures fall back to complete ready ranges and target bounds are enforced", async context => {
  const h = await harness(context), service = h.makeService({ preparedCandidateRangesOnly: true }); setup(service);
  assert.throws(() => service.setReadyRangeTarget({ campaignId: "campaign-1", target: 9, expectedVersion: 1,
    reason: "test target bounds", actorAccountId: "admin" }), /10 through 10000/);
  assert.equal(service.setReadyRangeTarget({ campaignId: "campaign-1", target: 10, expectedVersion: 1,
    reason: "lower target", actorAccountId: "admin" }).target, 10);
  const claim = service.claimCandidateScreening("campaign-1", 100);
  assert.ok(claim);
  assert.equal(service.failCandidateScreening(claim.claimId, "test timeout", true), true);
  const inventory = service.readyRangeInventory("campaign-1");
  assert.equal(inventory.readyRanges, "1");
  assert.equal(inventory.screening.status, "degraded");
  assert.equal(inventory.screening.timeouts, 1);
  const assignment = service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1", requestId: "fallback-ready", requestedRanges: 1 });
  assert.equal(assignment.status, "leased");
});

test("screening claims recover after expiry and share one durable evaluator slot across connections", async context => {
  const h = await harness(context), first = h.makeService({ preparedCandidateRangesOnly: true });
  const second = h.makeService({ preparedCandidateRangesOnly: true });
  setup(first, "campaign-1");
  setup(first, "campaign-2");
  const claim = first.claimCandidateScreening("campaign-1", 100);
  assert.ok(claim);
  assert.equal(second.claimCandidateScreening("campaign-2"), undefined,
    "a second service connection cannot exceed the shared one-worker screening limit");

  h.now.value += 101;
  assert.equal(second.recoverCandidateScreeningClaims(), 1);
  assert.equal(first.readyRangeInventory("campaign-1").readyRanges, "1");
  assert.equal(first.failCandidateScreening(claim.claimId, "late worker result"), false,
    "a stale worker cannot replace recovered inventory");
  const assignment = first.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1", requestId: "recovered-range", requestedRanges: 1 });
  assert.equal(assignment.status, "leased");
  if (assignment.status === "leased") assert.equal(assignment.assignment.interval.startId, claim.rangeStart);
});

test("account limits span campaigns and expiry immediately requeues the same range", async context => {
  const h = await harness(context), service = h.makeService();
  setup(service); setup(service, "campaign-2");
  const first = service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1", requestId: "first",
    requestedRanges: 1, maxOutstandingUnits: 1 });
  assert.equal(first.status, "leased");
  if (first.status !== "leased") return;
  assert.deepEqual(service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-2", requestId: "blocked",
    requestedRanges: 1, maxOutstandingUnits: 1 }), { status: "waiting", reason: "reservation-limit" });

  h.now.value += 86_400_001;
  const reassigned = service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1", requestId: "fresh",
    requestedRanges: 1, maxOutstandingUnits: 1 });
  assert.equal(reassigned.status, "leased");
  if (reassigned.status !== "leased") return;
  assert.deepEqual(reassigned.assignment.interval, first.assignment.interval);
  assert.equal(service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1", requestId: "first",
    requestedRanges: 1, maxOutstandingUnits: 1 }).status, "waiting", "stale request metadata cannot allocate or block the range");
  assert.equal(service.accountCampaignStatus("account-a", "campaign-1").outstandingUnits, 1,
    "only the fresh assignment counts as active work");
});

test("expired lease payloads become one-day tombstones and are pruned after the retry window", async context => {
  const h = await harness(context), service = h.makeService(); setup(service);
  const original = service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1", requestId: "original",
    requestedRanges: 1 });
  assert.equal(original.status, "leased");
  if (original.status !== "leased") return;
  const originalExpiry = Date.parse(original.assignment.lease.expiresAt);

  h.now.value = originalExpiry + 1;
  const retry = service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1", requestId: "fresh",
    requestedRanges: 1 });
  assert.equal(retry.status, "leased", "expiry immediately returns the same range for a fresh request ID");
  if (retry.status !== "leased") return;
  assert.deepEqual(retry.assignment.interval, original.assignment.interval);
  const db = new Database(h.databasePath);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM lease_requests WHERE request_id='original:0'").get()?.count, 0,
    "expired full request payload is removed immediately");
  assert.equal(db.prepare("SELECT retry_until_ms FROM lease_request_tombstones WHERE account_id='account-a' AND request_id='original:0'").get()?.retry_until_ms,
    originalExpiry + 24 * 60 * 60 * 1000);
  assert.equal(service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1", requestId: "original",
    requestedRanges: 1 }).status, "waiting", "same ID cannot allocate again during the 24-hour grace period");

  const cutoff = originalExpiry + 24 * 60 * 60 * 1000;
  h.now.value = cutoff + 1;
  service.sweepExpiredLeases();
  assert.equal(db.prepare("SELECT 1 FROM lease_request_tombstones WHERE account_id='account-a' AND request_id='original:0'").get(), undefined,
    "expired tombstone is deleted after the retry window");
  db.close();
});

test("lease-request tombstone cleanup is bounded per maintenance pass", async context => {
  const h = await harness(context), service = h.makeService(); setup(service);
  const db = new Database(h.databasePath);
  const insert = db.prepare(`INSERT INTO lease_request_tombstones (account_id, request_id, campaign_id, retry_until_ms)
    VALUES (?, ?, ?, ?)`);
  for (let i = 0; i < 5; i++) insert.run(`account-${i}`, `expired-${i}`, "campaign-1", h.now.value - 1);
  assert.equal(service.sweepExpiredLeases(2), 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM lease_request_tombstones").get()?.count, 3);
  db.close();
});

test("submission attribution and campaign progress are directly account-owned", async context => {
  const h = await harness(context), service = h.makeService(); setup(service);
  const result = service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1", requestId: "submit",
    requestedRanges: 1 });
  assert.equal(result.status, "leased");
  if (result.status !== "leased") return;
  const payload = { accountId: "account-a", submissionId: "submission-1", assignment: result.assignment,
    result: reportFor(result.assignment) };
  const receipt = service.submit(payload);
  assert.equal(service.submit(payload).submissionId, receipt.submissionId);
  const db = new Database(h.databasePath);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM lease_requests WHERE request_id='submit:0'").get()?.count, 0,
    "successful submission drops the full request payload");
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM lease_request_tombstones WHERE request_id='submit:0'").get()?.count, 1,
    "successful submission preserves request idempotency for the grace period");
  db.close();
  assert.equal(service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1", requestId: "submit",
    requestedRanges: 1 }).status, "waiting", "retry after submission cannot allocate another job during the grace period");
  assert.equal(service.accountCampaignStatus("account-a", "campaign-1").submittedCandidates, ranges(1));
  assert.throws(() => service.submit({ ...payload, accountId: "account-b" }), /another account/);
});

test("native evaluator submissions are checked against the leased build, not the campaign default build", async context => {
  const h = await harness(context), service = h.makeService(); setup(service);
  const evaluator = { semanticsRevision: "machine-1", buildId: "native-metal-build" };
  service.certifyEvaluator({ campaignId: "campaign-1", ...evaluator, backend: "Metal GPU", platform: "macos-arm64",
    reason: "Native result submission regression coverage", actorAccountId: "administrator" });
  const leased = service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1",
    requestId: "native-submit", requestedRanges: 1, evaluator });
  assert.equal(leased.status, "leased");
  if (leased.status !== "leased") return;

  const receipt = service.submit({ accountId: "account-a", submissionId: "native-submit-result",
    assignment: leased.assignment, result: reportFor(leased.assignment) });
  assert.equal(receipt.state, "received");
  assert.equal(receipt.jobId, leased.assignment.jobId);
});

test("accepted product commit deletes terminal operational rows and preserves campaign progress", async context => {
  const h = await harness(context), service = h.makeService(); setup(service);
  const leased = service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1", requestId: "accepted",
    requestedRanges: 1 });
  assert.equal(leased.status, "leased");
  if (leased.status !== "leased") return;
  const assignment = leased.assignment;
  service.submit({ accountId: "account-a", submissionId: "accepted-submission", assignment, result: reportFor(assignment) });
  const ingestion = service.nextPendingIngestion();
  assert.ok(ingestion);
  service.ingestOne(ingestion.submissionId);
  assert.equal(service.commitAcceptedRangeProduct({ decisionId: "accepted-decision", campaignId: "campaign-1",
    semanticsRevision: "machine-1", acceptedJobIds: [assignment.jobId], programs: [] }), "committed");
  assert.equal(service.accountCampaignStatus("account-a", "campaign-1").submittedCandidates, ranges(1));
  const db = new Database(h.databasePath);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE job_id=?").get(assignment.jobId)?.count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM submission_receipts WHERE submission_id='accepted-submission'").get()?.count, 0);
  db.close();
});

test("live full-range submissions go through independent validation, credit, product commit, and cleanup", async context => {
  const h = await harness(context), service = h.makeService(); setup(service);
  const primary = service.requestCandidateRanges({ accountId: "primary-account", campaignId: "campaign-1", requestId: "live-primary", requestedRanges: 1 });
  assert.equal(primary.status, "leased");
  if (primary.status !== "leased") return;
  const sameAccountNextRange = service.requestCandidateRanges({ accountId: "primary-account", campaignId: "campaign-1", requestId: "same-account-replay", requestedRanges: 1 });
  assert.equal(sameAccountNextRange.status, "leased");
  if (sameAccountNextRange.status === "leased") assert.notDeepEqual(sameAccountNextRange.assignment.interval, primary.assignment.interval,
    "the same account may receive new work, but cannot be assigned its own replay");
  const replay = service.requestCandidateRanges({ accountId: "replay-account", campaignId: "campaign-1", requestId: "live-replay", requestedRanges: 1 });
  assert.equal(replay.status, "leased");
  if (replay.status !== "leased") return;
  assert.deepEqual(replay.assignment.interval, primary.assignment.interval);
  assert.notEqual(replay.assignment.jobId, primary.assignment.jobId);
  const rangeId = service.job(primary.assignment.jobId).rangeId;
  assert.deepEqual(service.jobs(rangeId).map(job => job.role), ["primary", "replay"]);

  service.submit({ accountId: "primary-account", submissionId: "live-primary-result", assignment: primary.assignment, result: reportFor(primary.assignment) });
  const primaryIngestion = service.nextPendingIngestion();
  assert.ok(primaryIngestion);
  service.ingestOne(primaryIngestion.submissionId);
  assert.equal(service.range(rangeId).state, "awaiting_replay");
  assert.equal(service.account("primary-account").credit, 0, "primary gets no credit before range agreement");

  service.submit({ accountId: "replay-account", submissionId: "live-replay-result", assignment: replay.assignment, result: reportFor(replay.assignment) });
  const replayIngestion = service.nextPendingIngestion();
  assert.ok(replayIngestion);
  service.ingestOne(replayIngestion.submissionId);

  const primaryAccount = service.account("primary-account");
  const replayAccount = service.account("replay-account");
  assert.deepEqual([primaryAccount.credit, primaryAccount.searchCredit, primaryAccount.validationCredit, primaryAccount.reliability], [1, 1, 0, 6]);
  assert.deepEqual([replayAccount.credit, replayAccount.searchCredit, replayAccount.validationCredit, replayAccount.reliability], [1, 0, 1, 6]);
  assert.deepEqual(service.jobs(rangeId).map(job => job.state), ["accepted", "accepted"]);
  const db = new Database(h.databasePath);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE validation_range_id=?").get(rangeId) as {count:number}).count, 0);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM accepted_product_decisions").get() as {count:number}).count, 1);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM submission_receipts").get() as {count:number}).count, 0);
  db.close();
});

test("one account can request multiple ranges while leaving independent replay work for other accounts", async context => {
  const h = await harness(context), service = h.makeService(); setup(service);
  const outcome = service.requestCandidateRanges({ accountId: "fast-account", campaignId: "campaign-1", requestId: "two-ranges", requestedRanges: 2 });
  assert.equal(outcome.status, "leased");
  if (outcome.status !== "leased") return;
  assert.equal(outcome.assignments?.length, 2);
  assert.notDeepEqual(outcome.assignments?.[0]?.interval, outcome.assignments?.[1]?.interval);
  const other = service.requestCandidateRanges({ accountId: "independent-account", campaignId: "campaign-1", requestId: "first-replay", requestedRanges: 1 });
  assert.equal(other.status, "leased");
  if (other.status === "leased") assert.deepEqual(other.assignment.interval, outcome.assignments?.[0]?.interval);
});

test("winner replay completion commits retained program attribution with range acceptance", async context => {
  const h = await harness(context), service = h.makeService(); setup(service);
  const primary = service.requestCandidateRanges({ accountId: "winner-primary", campaignId: "campaign-1", requestId: "winner-primary", requestedRanges: 1 });
  const replay = service.requestCandidateRanges({ accountId: "winner-replay", campaignId: "campaign-1", requestId: "winner-replay", requestedRanges: 1 });
  assert.equal(primary.status, "leased"); assert.equal(replay.status, "leased");
  if (primary.status !== "leased" || replay.status !== "leased") return;
  const candidateId = primary.assignment.interval.startId;
  const length = effectiveProgramLength(BigInt(candidateId), 16);
  const resultFor = (assignment: AssignedInterval) => {
    const width = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
    return { protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
      leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
      outcomes: { halted: "1", cycled: (width - 1n).toString(), pruned: "0", errors: "0" },
      winnersByLength: { [length]: { bestScore: "1", winners: [{ id: candidateId }] } } };
  };
  service.submit({ accountId: "winner-primary", submissionId: "winner-primary-result", assignment: primary.assignment, result: resultFor(primary.assignment) });
  service.submit({ accountId: "winner-replay", submissionId: "winner-replay-result", assignment: replay.assignment, result: resultFor(replay.assignment) });
  for (const submissionId of ["winner-primary-result", "winner-replay-result"]) service.ingestOne(submissionId);
  const winnerReplay = service.claimReplayOne();
  assert.ok(winnerReplay);
  assert.equal(service.recordReplaySlice(winnerReplay, { status: "halted", actualScore: "1", steps: "1" }), "replayed");
  const db = new Database(h.databasePath);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM leaderboard_programs WHERE candidate_id=?").get(candidateId) as {count:number}).count, 1);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM leaderboard_program_contributors WHERE candidate_id=?").get(candidateId) as {count:number}).count, 2);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM jobs").get() as {count:number}).count, 0);
  db.close();
});

test("certified suffixes are derived from the cursor and leave no per-range rows", async context => {
  const h = await harness(context), service = h.makeService(); setup(service);
  const assignment = service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1", requestId: "after-skips",
    requestedRanges: 1 });
  assert.equal(assignment.status, "leased");
  if (assignment.status !== "leased") return;
  const firstOrdinaryRange = 17n << 56n;
  assert.equal(BigInt(assignment.assignment.interval.startId), firstOrdinaryRange);
  const db = new Database(h.databasePath);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='certified_suffix_ranges'").get(), undefined);
  db.close();
});

test("the 8000000 PRINT-zero family is generalized server-side and never leased", async context => {
  const h = await harness(context), service = h.makeService(); setup(service);
  const familyStart = 0x8000000n << 36n;
  const db = new Database(h.databasePath);
  db.prepare("UPDATE campaigns SET next_id=? WHERE campaign_id=?").run(familyStart.toString(), "campaign-1");
  db.close();

  const result = service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1",
    requestId: "skip-print-zero-family", requestedRanges: 1 });
  assert.equal(result.status, "leased");
  if (result.status !== "leased") return;
  assert.equal(BigInt(result.assignment.interval.startId), familyStart + RANGE,
    "the 8000000 prefix range is accounted for by its representative certificate, not sent to the client");
  assert.equal((BigInt(result.assignment.interval.startId) >> 36n).toString(16), "8000001");
});

test("length-16 campaign cursor can allocate the final range to exclusive endpoint 2^64", async context => {
  const h = await harness(context), service = h.makeService(); setup(service);
  const db = new Database(h.databasePath);
  db.prepare("UPDATE campaigns SET next_id=? WHERE campaign_id=?").run((UINT64_EXCLUSIVE_END - RANGE).toString(), "campaign-1");
  db.close();
  const result = service.requestCandidateRanges({ accountId: "account-a", campaignId: "campaign-1", requestId: "last-range",
    requestedRanges: 1 });
  assert.equal(result.status, "leased");
  if (result.status === "leased") assert.equal(result.assignment.interval.endId, UINT64_EXCLUSIVE_END.toString());
});
