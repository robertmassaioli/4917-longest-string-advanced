import { MAX_LISTED_WINNERS, winnerSummary } from "./candidate-range.js";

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

/** Merge exact partial unit summaries after proving their local chunks cover the assignment. */
export function mergeUnitResults(assignment, partials) {
  if (!Array.isArray(partials) || partials.length === 0) throw new RangeError("at least one completed chunk is required");
  const sorted = [...partials].sort((left, right) => {
    const a = BigInt(left.chunkInterval.startId), b = BigInt(right.chunkInterval.startId);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  let cursor = BigInt(assignment.interval.startId);
  const expectedEnd = BigInt(assignment.interval.endId);
  const totals = { halted: 0n, cycled: 0n, pruned: 0n, errors: 0n };
  const winnersByLength = Object.create(null);
  for (const partial of sorted) {
    const result = partial?.result;
    if (!result || result.jobId !== assignment.jobId || result.campaignId !== assignment.campaignId ||
      result.leaseGeneration !== assignment.lease.generation ||
      result.evaluator?.semanticsRevision !== assignment.evaluator?.semanticsRevision ||
      result.evaluator?.buildId !== assignment.evaluator?.buildId || BigInt(partial.chunkInterval.startId) !== cursor)
      throw new Error("CPU worker chunk result is stale or leaves a gap/overlap");
    const end = BigInt(partial.chunkInterval.endId);
    if (end <= cursor || end > expectedEnd) throw new Error("CPU worker chunk interval is outside its assignment");
    cursor = end;
    for (const key of Object.keys(totals)) {
      const value = result.outcomes?.[key];
      if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`invalid ${key} outcome count`);
      totals[key] += BigInt(value);
    }
    const chunkOutcomes = Object.values(result.outcomes).reduce((sum, value) => sum + BigInt(value), 0n);
    if (chunkOutcomes !== end - BigInt(partial.chunkInterval.startId))
      throw new Error("CPU worker outcome totals do not match its completed interval");
    if (!result.winnersByLength || typeof result.winnersByLength !== "object" || Array.isArray(result.winnersByLength))
      throw new Error("CPU worker returned invalid per-length winner summaries");
    for (const [length, bucket] of Object.entries(result.winnersByLength)) {
      if (!/^(?:[1-9]|1[0-6])$/.test(length) || Number(length) > assignment.length ||
        !bucket || typeof bucket !== "object" || !Array.isArray(bucket.winners) ||
        (bucket.bestScore === null) !== (bucket.winners.length === 0))
        throw new Error("CPU worker returned an inconsistent per-length winner summary");
      if (bucket.bestScore === null) continue;
      const score = BigInt(bucket.bestScore);
      for (const winner of bucket.winners) {
        const id = BigInt(winner.id);
        if (id < BigInt(partial.chunkInterval.startId) || id >= end || effectiveLengthForId(id, assignment.length) !== Number(length))
          throw new Error("CPU worker winner is outside its chunk or has the wrong effective length");
      }
      const tied = BigInt(bucket.tiedPrograms ?? bucket.winners.length);
      if (tied < BigInt(bucket.winners.length)) throw new Error("CPU worker returned an invalid tie count");
      const aggregate = winnersByLength[length] ??= { bestScore: null, winners: [], tiedPrograms: 0n };
      if (aggregate.bestScore === null || score > aggregate.bestScore) {
        aggregate.bestScore = score;
        aggregate.winners = [...bucket.winners];
        aggregate.tiedPrograms = tied;
      } else if (score === aggregate.bestScore) {
        aggregate.winners.push(...bucket.winners);
        aggregate.tiedPrograms += tied;
      }
    }
  }
  if (cursor !== expectedEnd) throw new Error("CPU worker results do not cover the complete assignment");
  const canonicalWinnersByLength = Object.fromEntries(Object.keys(winnersByLength)
    .sort((a, b) => Number(a) - Number(b))
    .map(length => [length, winnerSummary({
      ...winnersByLength[length],
      winners: winnersByLength[length].winners.sort((left, right) => {
        const a = BigInt(left.id), b = BigInt(right.id);
        return a < b ? -1 : a > b ? 1 : 0;
      }).slice(0, MAX_LISTED_WINNERS),
    })]));
  return {
    protocolVersion: sorted[0].result.protocolVersion,
    kind: "unit-result",
    jobId: assignment.jobId,
    campaignId: assignment.campaignId,
    leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator,
    outcomes: Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, value.toString()])),
    winnersByLength: canonicalWinnersByLength,
  };
}

function effectiveLengthForId(id, declaredLength) {
  let length = declaredLength;
  while (length > 1 && id % 16n === 0n) { length -= 1; id >>= 4n; }
  return length;
}
