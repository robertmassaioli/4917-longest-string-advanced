import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_LISTED_WINNERS,
  candidateSpaceSize,
  canonicalRangeFindingBytes,
  canonicalUnitResultBytes,
  parseAssignedInterval,
  parseCanonicalUnitResult,
  parseDecimalUint,
  UINT64_EXCLUSIVE_END,
  UINT64_MAX,
} from "./domain.ts";

const assignment = {
  protocolVersion: 3,
  kind: "assigned-interval",
  jobId: "job-1",
  campaignId: "campaign-1",
  length: 2,
  interval: { startId: "14", endId: "16" },
  lease: { generation: "3", token: "lease-secret", expiresAt: "2026-12-06T01:00:00Z" },
  evaluator: { semanticsRevision: "semantics-1", buildId: "build-1" },
};

function result(overrides: Record<string, unknown> = {}) {
  return {
    protocolVersion: 3,
    kind: "unit-result",
    jobId: "job-1",
    campaignId: "campaign-1",
    leaseGeneration: "3",
    evaluator: { semanticsRevision: "semantics-1", buildId: "build-1" },
    outcomes: { halted: "2", cycled: "0", pruned: "0", errors: "0" },
    winnersByLength: { "2": { bestScore: "9", winners: [{ id: "15" }, { id: "14" }] } },
    ...overrides,
  };
}

test("uint64 decimal parsing and length domains are exact", () => {
  assert.equal(parseDecimalUint(UINT64_MAX.toString()), UINT64_MAX);
  assert.equal(candidateSpaceSize(16), UINT64_EXCLUSIVE_END);
  assert.equal(candidateSpaceSize(1), 16n);
  assert.throws(() => parseDecimalUint("01"), /canonical unsigned decimal/);
  assert.throws(() => parseDecimalUint("-1"), /canonical unsigned decimal/);
  assert.throws(() => parseDecimalUint("18446744073709551616"), /maximum/);
  assert.throws(() => candidateSpaceSize(0), /length/);
  assert.throws(() => candidateSpaceSize(17), /length/);
});

test("assignment accepts exact length-16 half-open endpoint 2^64", () => {
  const parsed = parseAssignedInterval({
    ...assignment,
    length: 16,
    interval: {
      startId: UINT64_MAX.toString(),
      endId: UINT64_EXCLUSIVE_END.toString(),
    },
  });
  assert.equal(parsed.interval.startId, "18446744073709551615");
  assert.equal(parsed.interval.endId, "18446744073709551616");
});

test("unit result accounts exactly for a full 2^64-candidate domain", () => {
  const fullAssignment = {
    ...assignment,
    length: 16,
    interval: { startId: "0", endId: UINT64_EXCLUSIVE_END.toString() },
  };
  const fullResult = {
    ...result(),
    outcomes: { halted: UINT64_EXCLUSIVE_END.toString(), cycled: "0", pruned: "0", errors: "0" },
    winnersByLength: { "16": { bestScore: "9", winners: [{ id: "1" }] } },
  };
  assert.equal(parseCanonicalUnitResult(fullResult, fullAssignment).outcomes.halted, "18446744073709551616");
});

test("assignment rejects empty, reversed, out-of-domain and malformed wire data", () => {
  assert.throws(() => parseAssignedInterval({ ...assignment, interval: { startId: "15", endId: "15" } }), /non-empty/);
  assert.throws(() => parseAssignedInterval({ ...assignment, interval: { startId: "15", endId: "14" } }), /non-empty/);
  assert.throws(() => parseAssignedInterval({ ...assignment, interval: { startId: "0", endId: "257" } }), /maximum/);
  assert.throws(() => parseAssignedInterval({ ...assignment, length: 0 }), /length/);
  assert.throws(() => parseAssignedInterval({ ...assignment, protocolVersion: 1 }), /protocolVersion/);
  assert.throws(() => parseAssignedInterval({ ...assignment, extra: true }), /unknown field/);
  assert.throws(() => parseAssignedInterval({ ...assignment, lease: { ...assignment.lease, generation: "0" } }), /positive/);
  assert.throws(() => parseAssignedInterval({ ...assignment, lease: { ...assignment.lease, expiresAt: "tomorrow" } }), /ISO-8601/);
  assert.throws(() => parseAssignedInterval({ ...assignment, lease: { ...assignment.lease, expiresAt: "2026-02-31T01:00:00Z" } }), /ISO-8601/);
});

test("unit result canonicalizes all tied winners in deterministic ID order", () => {
  const parsed = parseCanonicalUnitResult(result(), assignment);
  assert.deepEqual(parsed.winnersByLength, { "2": { bestScore: "9", winners: [
    { id: "14" }, { id: "15" },
  ] } });
  assert.equal(parsed.validation.report, "reported");
  assert.equal(parsed.validation.winnerReplay, "pending");
  assert.equal(parsed.validation.assurance, "unselected");
  assert.deepEqual(parsed.outcomes, { halted: "2", cycled: "0", pruned: "0", errors: "0" });
});

test("ties beyond the listed winners are counted, checked and compared", () => {
  const wide = { ...assignment, length: 16, interval: { startId: "0", endId: "4096" } };
  const outcomes = { halted: "4096", cycled: "0", pruned: "0", errors: "0" };
  // IDs that end in a non-zero digit have length 16.
  const ids = Array.from({ length: 4096 }, (_, id) => id).filter(id => id % 16 !== 0).map(id => ({ id: String(id) }));
  const parse = (bucket: object) => parseCanonicalUnitResult(
    result({ outcomes, winnersByLength: { "16": { bestScore: "50", ...bucket } } }), wide);
  const listed = ids.slice(0, MAX_LISTED_WINNERS);

  const capped = parse({ winners: listed, tiedPrograms: "3840" });
  assert.deepEqual(capped.winnersByLength["16"], { bestScore: "50", winners: listed, tiedPrograms: "3840" });
  assert.deepEqual(parse({ winners: ids }), capped, "a client that lists every tie agrees with one that does not");
  assert.equal("tiedPrograms" in parse({ winners: listed }).winnersByLength["16"]!, false);

  const raw = (tiedPrograms: string) => result({ outcomes,
    winnersByLength: { "16": { bestScore: "50", winners: listed, tiedPrograms } } });
  assert.notEqual(canonicalRangeFindingBytes(raw("3840"), wide), canonicalRangeFindingBytes(raw("3839"), wide),
    "volunteers who count different ties disagree");
  assert.notEqual(canonicalUnitResultBytes(parse({ winners: listed, tiedPrograms: "3840" }), wide),
    canonicalUnitResultBytes(parse({ winners: listed, tiedPrograms: "3839" }), wide));

  assert.throws(() => parse({ winners: listed.slice(1), tiedPrograms: "3840" }), /tiedPrograms/);
  assert.throws(() => parse({ winners: listed, tiedPrograms: "1000" }), /tiedPrograms/);
  assert.throws(() => parse({ winners: listed, tiedPrograms: "4097" }), RangeError);
});

test("unit result may have halted candidates but no retained winners", () => {
  // The worker can omit halts below the long-program winner score threshold
  // while keeping exhaustive outcome accounting.
  const longAssignment = { ...assignment, length: 16, interval: { startId: "0", endId: "100" } };
  const parsed = parseCanonicalUnitResult(result({
    outcomes: { halted: "2", cycled: "0", pruned: "98", errors: "0" },
    winnersByLength: {},
  }), longAssignment);
  assert.deepEqual(parsed.winnersByLength, {});
  assert.equal(parsed.outcomes.halted, "2");
});

test("unit result rejects duplicate, out-of-range, and wrong-length winners", () => {
  assert.throws(() => parseCanonicalUnitResult(result({ winnersByLength: { "2": {
    bestScore: "9", winners: [{ id: "14" }, { id: "14" }],
  } } }), assignment), /duplicate IDs/);
  assert.throws(() => parseCanonicalUnitResult(result({ winnersByLength: { "2": { bestScore: "9", winners: [{ id: "16" }] } } }), assignment), /outside/);
  assert.throws(() => parseCanonicalUnitResult(result({ winnersByLength: { "1": { bestScore: "9", winners: [{ id: "14" }] } } }), assignment), /effective program length/);
  assert.throws(() => parseCanonicalUnitResult(result({ winnersByLength: { "2": { bestScore: "9", winners: [] } } }), assignment), /omitted/);
});

test("unit result requires exact terminal accounting and matching assignment identity", () => {
  assert.throws(() => parseCanonicalUnitResult(result({ interval: assignment.interval }), assignment), /unknown field interval/);
  assert.throws(() => parseCanonicalUnitResult(result({ length: 2 }), assignment), /unknown field length/);
  assert.throws(() => parseCanonicalUnitResult(result({
    outcomes: { halted: "1", cycled: "0", pruned: "0", errors: "0" },
  }), assignment), /exactly cover/);
  assert.throws(() => parseCanonicalUnitResult(result({
    outcomes: { halted: "1", cycled: "0", pruned: "0", errors: "1" },
  }), assignment), /errors block exact completion/);
  assert.throws(() => parseCanonicalUnitResult(result({ leaseGeneration: "4" }), assignment), /lease generation/);
  assert.throws(() => parseCanonicalUnitResult(result({ accountId: "other" }), assignment), /unknown field/);
  assert.throws(() => parseCanonicalUnitResult(result({ evaluator: { semanticsRevision: "old", buildId: "build-1" } }), assignment), /evaluator/);
  assert.throws(() => parseCanonicalUnitResult(result({ validation: { report: "reported", winnerReplay: "validated", assurance: "accepted" } }), assignment), /unknown field/);
});
