export const MAX_CPU_WORKERS = 8;

export function resolveCpuWorkerCount(setting = "auto", hardwareConcurrency = globalThis.navigator?.hardwareConcurrency,
  maxWorkers = MAX_CPU_WORKERS) {
  if (!Number.isInteger(maxWorkers) || maxWorkers < 1) throw new RangeError("maxWorkers must be a positive integer");
  const cap = Math.min(maxWorkers, MAX_CPU_WORKERS);
  if (setting === "auto" || setting === undefined || setting === null) {
    const reported = Number(hardwareConcurrency);
    if (!Number.isFinite(reported) || reported < 1) return 1;
    return Math.min(cap, Math.max(1, Math.floor(reported) - 2));
  }
  const requested = Number(setting);
  if (!Number.isInteger(requested) || requested < 1 || requested > cap)
    throw new RangeError(`CPU worker count must be between 1 and ${cap}, or auto`);
  return requested;
}

export function partitionCandidateInterval(startText, endText, chunkCount) {
  if (!Number.isInteger(chunkCount) || chunkCount < 1) throw new RangeError("chunkCount must be a positive integer");
  const start = BigInt(startText);
  const end = BigInt(endText);
  if (start < 0n || end <= start) throw new RangeError("interval must satisfy 0 <= start < end");
  const count = end - start;
  const chunks = count < BigInt(chunkCount) ? Number(count) : chunkCount;
  const base = count / BigInt(chunks);
  const remainder = count % BigInt(chunks);
  const ranges = [];
  let cursor = start;
  for (let index = 0; index < chunks; index++) {
    const size = base + (BigInt(index) < remainder ? 1n : 0n);
    const next = cursor + size;
    ranges.push({ startId: cursor.toString(), endId: next.toString() });
    cursor = next;
  }
  if (cursor !== end) throw new Error("interval partition failed to cover its endpoint");
  return ranges;
}

/** Merge exact partial unit summaries after proving their intervals cover the assignment. */
export function mergeUnitResults(assignment, partials) {
  if (!Array.isArray(partials) || partials.length === 0) throw new RangeError("at least one completed chunk is required");
  const sorted = [...partials].sort((left, right) => {
    const a = BigInt(left.result.interval.startId), b = BigInt(right.result.interval.startId);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  let cursor = BigInt(assignment.interval.startId);
  const expectedEnd = BigInt(assignment.interval.endId);
  const totals = { halted: 0n, cycled: 0n, pruned: 0n, errors: 0n };
  let bestScore = null;
  let winners = [];
  for (const partial of sorted) {
    const result = partial?.result;
    if (!result || result.jobId !== assignment.jobId || result.campaignId !== assignment.campaignId ||
      result.runId !== assignment.runId || result.length !== assignment.length ||
      result.leaseGeneration !== assignment.lease.generation ||
      result.evaluator?.semanticsRevision !== assignment.evaluator?.semanticsRevision ||
      result.evaluator?.buildId !== assignment.evaluator?.buildId || BigInt(result.interval.startId) !== cursor)
      throw new Error("CPU worker chunk result is stale or leaves a gap/overlap");
    const end = BigInt(result.interval.endId);
    if (end <= cursor || end > expectedEnd) throw new Error("CPU worker chunk interval is outside its assignment");
    cursor = end;
    for (const key of Object.keys(totals)) {
      const value = result.outcomes?.[key];
      if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`invalid ${key} outcome count`);
      totals[key] += BigInt(value);
    }
    const chunkOutcomes = Object.values(result.outcomes).reduce((sum, value) => sum + BigInt(value), 0n);
    if (chunkOutcomes !== end - BigInt(result.interval.startId))
      throw new Error("CPU worker outcome totals do not match its completed interval");
    if (result.bestScore !== null) {
      const score = BigInt(result.bestScore);
      if (!Array.isArray(result.winners) || result.winners.some(winner =>
        BigInt(winner.id) < BigInt(result.interval.startId) || BigInt(winner.id) >= end || BigInt(winner.score) !== score))
        throw new Error("CPU worker winner summary is inconsistent with its chunk");
      if (bestScore === null || score > bestScore) { bestScore = score; winners = [...result.winners]; }
      else if (score === bestScore) winners.push(...result.winners);
    } else if (result.winners?.length) throw new Error("CPU worker returned winners without a best score");
  }
  if (cursor !== expectedEnd) throw new Error("CPU worker results do not cover the complete assignment");
  winners.sort((left, right) => {
    const a = BigInt(left.id), b = BigInt(right.id);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return {
    protocolVersion: sorted[0].result.protocolVersion,
    kind: "unit-result",
    jobId: assignment.jobId,
    campaignId: assignment.campaignId,
    runId: assignment.runId,
    length: assignment.length,
    interval: assignment.interval,
    leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator,
    outcomes: Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, value.toString()])),
    bestScore: bestScore === null ? null : bestScore.toString(),
    winners,
  };
}
