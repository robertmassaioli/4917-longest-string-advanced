import test from "node:test";
import assert from "node:assert/strict";
import { CANDIDATE_RANGE_SIZE } from "../../../../shared/domain.ts";
import { generalizedCandidateFamilies, pageGeneralizedCandidateFamily } from "../../../../coordinator/core/generalized-candidate-family.ts";
import { generalizeCertifiedSuffixRange } from "../../../../coordinator/core/certified-suffix-generalizer.ts";

test("generalized suffix accounting partitions the full range by effective length", () => {
  const rangeStart = 0x1100000n * CANDIDATE_RANGE_SIZE;
  const families = generalizedCandidateFamilies(rangeStart, 0n);
  assert.equal(families.length, 16);
  assert.equal(families[1]?.candidateCount, "1");
  assert.equal(families[1]?.firstCandidateId, rangeStart.toString());
  assert.equal(families[1]?.winnerEligible, false, "zero-output candidates cannot be winners");
  assert.equal(families[7]?.effectiveLength, 8);
  assert.equal(families[7]?.candidateCount, "15");
  assert.equal(families[8]?.effectiveLength, 9);
  assert.equal(families[8]?.candidateCount, "240");
  assert.equal(families[15]?.effectiveLength, 16);
  assert.equal(families[15]?.candidateCount, (15n * (1n << 32n)).toString());
  assert.equal(families.reduce((total, family) => total + BigInt(family.candidateCount), 0n), CANDIDATE_RANGE_SIZE);
  assert.ok(families.slice(6).every(family => !family.winnerEligible));
  assert.ok(generalizedCandidateFamilies(rangeStart, 16n).every(family => family.winnerEligible));

  const wideSpan = generalizedCandidateFamilies(rangeStart, 0n, rangeStart + 2n * CANDIDATE_RANGE_SIZE);
  assert.equal(wideSpan.reduce((total, family) => total + BigInt(family.candidateCount), 0n), 2n * CANDIDATE_RANGE_SIZE);
});

test("compact family paging emits exact, ordered IDs without expanding the family", () => {
  const rangeStart = 0x1100000n * CANDIDATE_RANGE_SIZE;
  const rangeEnd = rangeStart + CANDIDATE_RANGE_SIZE;
  const scale = 1n << 28n;
  const first = pageGeneralizedCandidateFamily({ rangeStart, rangeEnd, effectiveLength: 9, offset: 0n, limit: 3 });
  assert.deepEqual(first, [rangeStart + scale, rangeStart + 2n * scale, rangeStart + 3n * scale]);
  const nextUpperGroup = pageGeneralizedCandidateFamily({ rangeStart, rangeEnd, effectiveLength: 9, offset: 15n, limit: 2 });
  assert.deepEqual(nextUpperGroup, [rangeStart + 17n * scale, rangeStart + 18n * scale]);
  assert.deepEqual(pageGeneralizedCandidateFamily({ rangeStart, rangeEnd, effectiveLength: 9, offset: 240n, limit: 2 }), []);
  assert.deepEqual(pageGeneralizedCandidateFamily({ rangeStart, rangeEnd, effectiveLength: 2, offset: 0n, limit: 2 }), [rangeStart]);
});

test("invalid generalized range and paging bounds are rejected", () => {
  assert.throws(() => generalizedCandidateFamilies(1n, 0n), /aligned/);
  assert.throws(() => generalizedCandidateFamilies(-CANDIDATE_RANGE_SIZE, 0n), /aligned/);
  assert.throws(() => generalizedCandidateFamilies(0n, 0n, 1n), /aligned/);
  assert.throws(() => pageGeneralizedCandidateFamily({ rangeStart: 0n, rangeEnd: CANDIDATE_RANGE_SIZE, effectiveLength: 16, offset: -1n, limit: 1 }), /offset/);
  assert.throws(() => pageGeneralizedCandidateFamily({ rangeStart: 0n, rangeEnd: CANDIDATE_RANGE_SIZE, effectiveLength: 16, offset: 0n, limit: 10_001 }), /limit/);
});

test("certified PRINT-zero suffix family keeps its one-character score", () => {
  const certificate = generalizeCertifiedSuffixRange(16, 0x8000000n << 36n);
  assert.equal(certificate?.score, "1");
  assert.equal(certificate?.steps, "2");
  assert.equal(certificate?.accessMask, 0x0007);
});
