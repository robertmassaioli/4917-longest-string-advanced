/**
 * Canonical v1 worker-result hash bytes. Keep this fixed-order JSON array in
 * sync with shared/domain.ts:canonicalUnitResultBytes. Every exact quantity
 * except the declared length is canonical decimal text.
 */
export function canonicalUnitResultBytes(result) {
  return JSON.stringify([
    "proposal18-unit-result-v1",
    result.protocolVersion,
    result.kind,
    result.jobId,
    result.campaignId,
    result.runId,
    result.length,
    result.interval.startId,
    result.interval.endId,
    result.leaseGeneration,
    result.evaluator.semanticsRevision,
    result.evaluator.buildId,
    result.outcomes.halted,
    result.outcomes.cycled,
    result.outcomes.pruned,
    result.outcomes.errors,
    result.bestScore,
    result.winners.map(winner => [winner.id, winner.score]),
  ]);
}

export async function hashUnitResult(result) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalUnitResultBytes(result)),
  );
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
