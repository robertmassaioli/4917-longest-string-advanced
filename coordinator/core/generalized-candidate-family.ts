import {
  CANDIDATE_PREFIX_NIBBLES,
  CANDIDATE_RANGE_SIZE,
  effectiveProgramLength,
} from "../../shared/domain.ts";

export interface GeneralizedCandidateFamily {
  effectiveLength: number;
  candidateCount: string;
  firstCandidateId: string;
  /** Prefix is fixed; the suffix has this many free nibbles before its last nonzero nibble. */
  variableSuffixNibbles: number;
  trailingZeroNibbles: number;
  canonical: boolean;
  winnerEligible: boolean;
}

/**
 * Partition one complete seven-plus-nine range by the existing trailing-zero
 * effective-length rule. All members have the representative's outcome when
 * its access trace proves all nine suffix cells untouched.
 */
export function generalizedCandidateFamilies(rangeStart: bigint, outputCharacters: bigint): GeneralizedCandidateFamily[] {
  if (rangeStart < 0n || rangeStart % CANDIDATE_RANGE_SIZE !== 0n || rangeStart >= (1n << 64n)) {
    throw new RangeError("rangeStart must be an aligned length-16 candidate range");
  }
  if (outputCharacters < 0n) throw new RangeError("outputCharacters must be non-negative");

  const canonicalLength = effectiveProgramLength(rangeStart, 16);
  const prefix = rangeStart >> 36n;
  const families: GeneralizedCandidateFamily[] = [{
    effectiveLength: canonicalLength,
    candidateCount: "1",
    firstCandidateId: rangeStart.toString(),
    variableSuffixNibbles: 0,
    trailingZeroNibbles: 16 - canonicalLength,
    canonical: true,
    winnerEligible: canonicalLength < 7 || outputCharacters > 15n,
  }];

  for (let length = CANDIDATE_PREFIX_NIBBLES + 1; length <= 16; length += 1) {
    const trailingZeroNibbles = 16 - length;
    const step = 1n << BigInt(trailingZeroNibbles * 4);
    const firstCandidateId = rangeStart + step;
    const candidateCount = 15n * (1n << BigInt((length - 8) * 4));
    // `prefix` is read here as a consistency guard: the complete suffix family
    // belongs to exactly the seven-nibble prefix encoded by rangeStart.
    if ((firstCandidateId >> 36n) !== prefix) throw new Error("generalized family escaped its fixed prefix");
    families.push({
      effectiveLength: length,
      candidateCount: candidateCount.toString(),
      firstCandidateId: firstCandidateId.toString(),
      variableSuffixNibbles: length - CANDIDATE_PREFIX_NIBBLES - 1,
      trailingZeroNibbles,
      canonical: false,
      winnerEligible: length < 7 || outputCharacters > 15n,
    });
  }

  return families;
}

/** Generate a page of IDs from the compact suffix pattern without expanding it in storage. */
export function pageGeneralizedCandidateFamily(input: {
  rangeStart: bigint;
  family: GeneralizedCandidateFamily;
  offset: bigint;
  limit: number;
}): bigint[] {
  const { rangeStart, family, offset, limit } = input;
  if (rangeStart < 0n || rangeStart % CANDIDATE_RANGE_SIZE !== 0n) throw new RangeError("rangeStart is not aligned");
  if (offset < 0n) throw new RangeError("offset must be non-negative");
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 10_000) throw new RangeError("limit must be from 0 through 10000");
  const count = BigInt(family.candidateCount);
  if (offset >= count || limit === 0) return [];
  if (family.canonical) return offset === 0n ? [rangeStart] : [];

  const pageCount = BigInt(limit) < count - offset ? BigInt(limit) : count - offset;
  const trailingZeroNibbles = family.trailingZeroNibbles;
  const scale = 1n << BigInt(trailingZeroNibbles * 4);
  const lastDigitBase = 16n * scale;
  const perUpperPrefix = 15n;
  const ids: bigint[] = [];
  for (let index = 0n; index < pageCount; index += 1n) {
    const ordinal = offset + index;
    const upper = ordinal / perUpperPrefix;
    const nonzeroLast = ordinal % perUpperPrefix + 1n;
    ids.push(rangeStart + upper * lastDigitBase + nonzeroLast * scale);
  }
  return ids;
}
