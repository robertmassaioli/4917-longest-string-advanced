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
  const suffixSize = 1n << BigInt(CANDIDATE_SUFFIX_NIBBLES * 4);
  if (rangeStart < 0n || rangeStart >= domainEnd || rangeStart % suffixSize !== 0n) return undefined;

  // The first candidate is the fixed seven-nibble prefix followed by nine zero nibbles.
  const representativeId = rangeStart;
  const candidate = representativeId.toString(16).padStart(16, "0");
  const first = Number.parseInt(candidate[0]!, 16);
  const second = Number.parseInt(candidate[1]!, 16);
  let proofId: CertifiedSuffixRange["proofId"] | undefined;
  if (first === 0) proofId = "entry-halt-pattern-sound-v1";
  else if (first >= 1 && first <= 7 && second === 0) proofId = "silent-opcode-halt-pattern-sound-v1";
  if (!proofId) return undefined;

  const rangeEnd = rangeStart + suffixSize;
  return { rangeStart, rangeEnd, representativeId, candidateCount: suffixSize, proofId, outcome: "halted", score: "0" };
}
