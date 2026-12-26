/**
 * Canonical v3 result digest bytes. Keep this fixed-order JSON array in sync
 * with shared/domain.ts:canonicalUnitResultBytes. This digest is server-side
 * idempotency metadata; clients do not include it in submissions.
 */
export function canonicalUnitResultBytes(result, assignment) {
  return JSON.stringify([
    "proposal18-unit-result-v3",
    result.protocolVersion,
    result.kind,
    result.jobId,
    result.campaignId,
    assignment.interval.startId,
    assignment.interval.endId,
    result.leaseGeneration,
    result.evaluator.semanticsRevision,
    result.evaluator.buildId,
    result.outcomes.halted,
    result.outcomes.cycled,
    result.outcomes.pruned,
    result.outcomes.errors,
    Object.keys(result.winnersByLength).sort((a, b) => Number(a) - Number(b)).map(length => [
      length,
      result.winnersByLength[length].bestScore,
      result.winnersByLength[length].winners.map(winner => winner.id),
      ...(result.winnersByLength[length].tiedPrograms === undefined ? [] : [result.winnersByLength[length].tiedPrograms]),
    ]),
  ]);
}

export async function hashUnitResult(result, assignment) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalUnitResultBytes(result, assignment)),
  );
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
