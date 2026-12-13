import { CANDIDATE_RANGE_SIZE, UINT64_EXCLUSIVE_END } from "../../shared/domain.ts";

export interface GeneralizedCandidateFamily {
  effectiveLength: number;
  candidateCount: string;
  firstCandidateId: string | null;
  winnerEligible: boolean;
}

function ceilDiv(value: bigint, divisor: bigint): bigint {
  return (value + divisor - 1n) / divisor;
}

function validateInterval(rangeStart: bigint, rangeEnd: bigint): void {
  if (rangeStart < 0n || rangeEnd <= rangeStart || rangeEnd > UINT64_EXCLUSIVE_END ||
      rangeStart % CANDIDATE_RANGE_SIZE !== 0n || rangeEnd % CANDIDATE_RANGE_SIZE !== 0n) {
    throw new RangeError("generalized interval must contain aligned length-16 candidate ranges");
  }
}

function qBounds(rangeStart: bigint, rangeEnd: bigint, effectiveLength: number): { start: bigint; end: bigint; step: bigint } {
  const step = 1n << BigInt((16 - effectiveLength) * 4);
  return { start: ceilDiv(rangeStart, step), end: ceilDiv(rangeEnd, step), step };
}

function validQCount(start: bigint, end: bigint, effectiveLength: number): bigint {
  const allMultiples = end - start;
  if (effectiveLength === 1) return allMultiples;
  // For lengths > 1, the nibble immediately before the zero-padded tail must
  // be nonzero. In q-space, discard every sixteenth multiple.
  return allMultiples - (ceilDiv(end, 16n) - ceilDiv(start, 16n));
}

function selectQ(start: bigint, end: bigint, effectiveLength: number, offset: bigint): bigint {
  let low = start;
  let high = end;
  const targetCount = offset + 1n;
  while (low < high) {
    const middle = (low + high) / 2n;
    if (validQCount(start, middle + 1n, effectiveLength) >= targetCount) high = middle;
    else low = middle + 1n;
  }
  return low;
}

/**
 * Partition an aligned interval into exact effective-length families under
 * `effectiveProgramLength`'s trailing-zero rule. The interval may be one
 * 7+9 range or a wider checked proof span.
 */
export function generalizedCandidateFamilies(
  rangeStart: bigint,
  outputCharacters: bigint,
  rangeEnd = rangeStart + CANDIDATE_RANGE_SIZE,
): GeneralizedCandidateFamily[] {
  validateInterval(rangeStart, rangeEnd);
  if (outputCharacters < 0n) throw new RangeError("outputCharacters must be non-negative");
  return Array.from({ length: 16 }, (_, index) => {
    const effectiveLength = index + 1;
    const bounds = qBounds(rangeStart, rangeEnd, effectiveLength);
    const candidateCount = validQCount(bounds.start, bounds.end, effectiveLength);
    const firstCandidateId = candidateCount === 0n ? null : (selectQ(bounds.start, bounds.end, effectiveLength, 0n) * bounds.step).toString();
    return {
      effectiveLength,
      candidateCount: candidateCount.toString(),
      firstCandidateId,
      winnerEligible: outputCharacters > 0n && (effectiveLength < 7 || outputCharacters > 15n),
    };
  });
}

/** Generate a page of IDs from a compact interval/effective-length predicate. */
export function pageGeneralizedCandidateFamily(input: {
  rangeStart: bigint;
  rangeEnd: bigint;
  effectiveLength: number;
  offset: bigint;
  limit: number;
}): bigint[] {
  const { rangeStart, rangeEnd, effectiveLength, offset, limit } = input;
  validateInterval(rangeStart, rangeEnd);
  if (!Number.isSafeInteger(effectiveLength) || effectiveLength < 1 || effectiveLength > 16)
    throw new RangeError("effectiveLength must be from 1 through 16");
  if (offset < 0n) throw new RangeError("offset must be non-negative");
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 10_000) throw new RangeError("limit must be from 0 through 10000");
  if (limit === 0) return [];

  const bounds = qBounds(rangeStart, rangeEnd, effectiveLength);
  const count = validQCount(bounds.start, bounds.end, effectiveLength);
  const amount = BigInt(limit) < count - offset ? BigInt(limit) : count - offset;
  if (amount <= 0n) return [];
  const ids: bigint[] = [];
  for (let index = 0n; index < amount; index += 1n) {
    const q = selectQ(bounds.start, bounds.end, effectiveLength, offset + index);
    ids.push(q * bounds.step);
  }
  return ids;
}
