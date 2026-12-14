export const PREFIX_REPLAY_SINGLE_FREE_NIBBLES = 6;
export const PREFIX_REPLAY_MULTI_FREE_NIBBLES = 5;

export function prefixReplayFreeSuffixNibbles(workerCount) {
  if (!Number.isInteger(workerCount) || workerCount < 1) throw new RangeError("prefix replay worker count must be positive");
  return workerCount > 1 ? PREFIX_REPLAY_MULTI_FREE_NIBBLES : PREFIX_REPLAY_SINGLE_FREE_NIBBLES;
}

const SUFFIX_BITS = 36n;
const SUFFIX_DOMAIN = 1n << SUFFIX_BITS;

/** Split one assigned 7+9 range into complete, aligned C-ABI suffix blocks. */
export function partitionPrefixReplayInterval(interval, freeSuffixNibbles) {
  if (!Number.isInteger(freeSuffixNibbles) || freeSuffixNibbles < 0 || freeSuffixNibbles > 9)
    throw new RangeError("free suffix nibble count must be between 0 and 9");
  const start = BigInt(interval.startId), end = BigInt(interval.endId);
  if (start < 0n || end <= start || end > (1n << 64n)) throw new RangeError("invalid prefix replay interval");
  const prefix = start >> SUFFIX_BITS;
  if (prefix >= (1n << 28n) || (end - 1n) >> SUFFIX_BITS !== prefix)
    throw new RangeError("prefix replay interval must stay within one seven-nibble prefix");
  const suffixStart = start & (SUFFIX_DOMAIN - 1n);
  const suffixEnd = ((end - 1n) & (SUFFIX_DOMAIN - 1n)) + 1n;
  const blockSize = 1n << BigInt(4 * freeSuffixNibbles);
  if (suffixStart % blockSize !== 0n || suffixEnd % blockSize !== 0n)
    throw new RangeError("prefix replay interval boundaries must align to the chosen suffix block size");
  const blocks = [];
  for (let cursor = suffixStart; cursor < suffixEnd; cursor += blockSize) {
    const blockEnd = cursor + blockSize;
    if (blockEnd > SUFFIX_DOMAIN) throw new RangeError("prefix replay block crosses its seven-nibble prefix");
    blocks.push({ prefixId: prefix.toString(), suffixStart: cursor.toString(), freeSuffixNibbles,
      interval: { startId: (prefix * SUFFIX_DOMAIN + cursor).toString(),
        endId: (prefix * SUFFIX_DOMAIN + blockEnd).toString() } });
  }
  if (blocks.length === 0 || blocks[0].interval.startId !== start.toString() ||
      blocks.at(-1).interval.endId !== end.toString())
    throw new Error("prefix replay blocks failed exact interval coverage");
  return blocks;
}

export function combineU64Words(low, high) {
  return (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0);
}

export function splitU64Words(value) {
  const parsed = BigInt(value);
  return [Number(parsed & 0xffff_ffffn), Number((parsed >> 32n) & 0xffff_ffffn)];
}

export function pendingPrefixReplayBlockIndexes(blockCount, completedIndexes) {
  if (!Number.isInteger(blockCount) || blockCount < 0) throw new RangeError("block count must be nonnegative");
  const completed = completedIndexes instanceof Set ? completedIndexes : new Set(completedIndexes);
  for (const index of completed)
    if (!Number.isInteger(index) || index < 0 || index >= blockCount) throw new RangeError("completed block index is outside the session");
  return Array.from({ length: blockCount }, (_, index) => index).filter(index => !completed.has(index));
}

export function takeNextPrefixReplayBlockIndex(queue, { pauseRequested = false, stopRequested = false,
  deadlineEpochMs = Infinity, now = Date.now() } = {}) {
  if (pauseRequested) return { reason: "paused", index: null };
  if (stopRequested) return { reason: "stopped", index: null };
  if (now >= deadlineEpochMs) return { reason: "expired", index: null };
  if (queue.length === 0) return { reason: "complete", index: null };
  return { reason: null, index: queue.shift() };
}

/** Convert one C ABI summary into the existing assigned-unit partial shape. */
export function prefixReplaySummaryToPartial(assignment, interval, words, winnersByLength) {
  if (!(words instanceof Uint32Array) || words.length < 16 * 16)
    throw new TypeError("prefix replay summary must contain 16 buckets of 16 words");
  const outcomes = { halted: 0n, cycled: 0n, pruned: 0n, errors: 0n };
  const winners = Object.create(null);
  for (let index = 0; index < 16; index++) {
    const offset = index * 16;
    const fields = Array.from({ length: 8 }, (_, field) => combineU64Words(words[offset + field * 2], words[offset + field * 2 + 1]));
    const [halted, cycled, pruned, errors, score, count, , represented] = fields;
    if (represented !== halted + cycled + pruned + errors)
      throw new Error("prefix replay outcome counts do not match represented IDs");
    outcomes.halted += halted; outcomes.cycled += cycled; outcomes.pruned += pruned; outcomes.errors += errors;
    if (count > 0n) {
      const length = String(index + 1);
      const ids = winnersByLength[length];
      if (!Array.isArray(ids) || BigInt(ids.length) !== count)
        throw new Error("prefix replay winner list was truncated");
      winners[length] = { bestScore: score.toString(), winners: ids.map(id => ({ id: String(id) })) };
    }
  }
  if (Object.values(outcomes).reduce((sum, value) => sum + value, 0n) !==
      BigInt(interval.endId) - BigInt(interval.startId))
    throw new Error("prefix replay summary does not cover its block interval");
  return {
    chunkInterval: interval,
    result: { protocolVersion: assignment.protocolVersion, kind: "unit-result", jobId: assignment.jobId,
      campaignId: assignment.campaignId, leaseGeneration: assignment.lease.generation,
      evaluator: assignment.evaluator,
      outcomes: Object.fromEntries(Object.entries(outcomes).map(([key, value]) => [key, value.toString()])),
      winnersByLength: winners },
  };
}
