import test from "node:test";
import assert from "node:assert/strict";
import { CANDIDATE_RANGE_SIZE } from "../../../../shared/domain.ts";
import { generalizedCandidateFamilies, pageGeneralizedCandidateFamily } from "../../../../coordinator/core/generalized-candidate-family.ts";

test("generalized suffix accounting partitions the full range by effective length", () => {
  const rangeStart = 0x1100000n * CANDIDATE_RANGE_SIZE;
  const families = generalizedCandidateFamilies(rangeStart, 0n);
  assert.equal(families[0]?.effectiveLength, 2);
  assert.equal(families[0]?.candidateCount, "1");
  assert.equal(families[0]?.winnerEligible, true);
  assert.equal(families.length, 10);
  assert.equal(families[1]?.effectiveLength, 8);
  assert.equal(families[1]?.candidateCount, "15");
  assert.equal(families[2]?.effectiveLength, 9);
  assert.equal(families[2]?.candidateCount, "240");
  assert.equal(families[9]?.effectiveLength, 16);
  assert.equal(families[9]?.candidateCount, (15n * (1n << 32n)).toString());
  assert.equal(families.reduce((total, family) => total + BigInt(family.candidateCount), 0n), CANDIDATE_RANGE_SIZE);
  assert.ok(families.slice(1).every(family => !family.winnerEligible));
  assert.ok(generalizedCandidateFamilies(rangeStart, 16n).every(family => family.winnerEligible));
});

test("compact family paging emits exact, ordered IDs without expanding the family", () => {
  const rangeStart = 0x1100000n * CANDIDATE_RANGE_SIZE;
  const length9 = generalizedCandidateFamilies(rangeStart, 16n)[2]!;
  const scale = 1n << 28n;
  const first = pageGeneralizedCandidateFamily({ rangeStart, family: length9, offset: 0n, limit: 3 });
  assert.deepEqual(first, [rangeStart + scale, rangeStart + 2n * scale, rangeStart + 3n * scale]);
  const nextUpperGroup = pageGeneralizedCandidateFamily({ rangeStart, family: length9, offset: 15n, limit: 2 });
  assert.deepEqual(nextUpperGroup, [rangeStart + 17n * scale, rangeStart + 18n * scale]);
  assert.deepEqual(pageGeneralizedCandidateFamily({ rangeStart, family: length9, offset: 240n, limit: 2 }), []);
});

test("invalid generalized range and paging bounds are rejected", () => {
  assert.throws(() => generalizedCandidateFamilies(1n, 0n), /aligned/);
  assert.throws(() => generalizedCandidateFamilies(-CANDIDATE_RANGE_SIZE, 0n), /aligned/);
  const family = generalizedCandidateFamilies(0n, 16n)[1]!;
  assert.throws(() => pageGeneralizedCandidateFamily({ rangeStart: 0n, family, offset: -1n, limit: 1 }), /offset/);
  assert.throws(() => pageGeneralizedCandidateFamily({ rangeStart: 0n, family, offset: 0n, limit: 10_001 }), /limit/);
});
