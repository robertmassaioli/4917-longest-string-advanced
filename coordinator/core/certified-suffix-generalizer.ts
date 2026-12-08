import { CANDIDATE_SUFFIX_NIBBLES, candidateSpaceSize } from "../../shared/domain.ts";

export interface CertifiedSuffixRange {
  rangeStart: bigint;
  rangeEnd: bigint;
  representativeId: bigint;
  candidateCount: bigint;
  proofId: "entry-halt-pattern-sound-v1" | "silent-opcode-halt-pattern-sound-v1";
  outcome: "halted";
  score: "0";
}

/**
 * Apply only the suffix-generalisation shapes backed by the checked Lean rules
 * `entryHaltPattern_sound` and `silentThenHaltPattern_sound`. These families
 * score zero, below the known one-character candidate `8,0,...`, so they
 * cannot contain a winner. Unsupported representatives stay dispatchable;
 * observed access alone never certifies a range.
 */
export function generalizeCertifiedSuffixRange(length: number, rangeStart: bigint): CertifiedSuffixRange | undefined {
  if (length !== 16) return undefined;
  const domainEnd = candidateSpaceSize(length);
  const candidateRangeSize = 1n << BigInt(CANDIDATE_SUFFIX_NIBBLES * 4);
  if (rangeStart < 0n || rangeStart >= domainEnd || rangeStart % candidateRangeSize !== 0n) return undefined;

  // The first candidate is the fixed seven-nibble prefix followed by nine zero nibbles.
  const representativeId = rangeStart;
  const candidate = representativeId.toString(16).padStart(16, "0");
  const first = Number.parseInt(candidate[0]!, 16);
  const second = Number.parseInt(candidate[1]!, 16);
  let proofId: CertifiedSuffixRange["proofId"] | undefined;
  let rangeEnd: bigint;
  if (first === 0) {
    proofId = "entry-halt-pattern-sound-v1";
    // Entry HALT ignores every other nibble, so certify the entire contiguous
    // 0x0... memory family in one record instead of visiting 2^24 ranges.
    rangeEnd = 1n << 60n;
  } else if (first >= 1 && first <= 7 && second === 0) {
    proofId = "silent-opcode-halt-pattern-sound-v1";
    // The silent-opcode/HALT proof constrains only cells 0 and 1. Certify the
    // rest of this leading-byte family at once (2^20 candidate ranges).
    rangeEnd = ((rangeStart >> 56n) + 1n) << 56n;
  } else return undefined;
  if (!proofId) return undefined;

  if (rangeEnd > domainEnd || rangeEnd <= rangeStart) return undefined;
  return { rangeStart, rangeEnd, representativeId, candidateCount: rangeEnd - rangeStart, proofId, outcome: "halted", score: "0" };
}
