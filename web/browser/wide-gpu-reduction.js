import { MAX_LISTED_WINNERS } from "./candidate-range.js";

export const WIDE_GPU_TILE_SIZE = 256;
export const WIDE_GPU_SUMMARY_WORDS_PER_TILE = 21;
const WIDE_GPU_PROFILE_SUMMARY_WORDS_PER_TILE = 22;
export const WIDE_GPU_MAX_BATCH_SIZE = 1_048_576;
export const WIDE_GPU_SECOND_PASS_BUDGET = 4096;
const WORD_BYTES = Uint32Array.BYTES_PER_ELEMENT;

/** Mirror the full-batch WGSL lane permutation for its coverage and ID tests. */
export function wideGpuLogicalCandidateIndex(physicalIndex, count, idMode = false) {
  if (!Number.isInteger(count) || count < 1 || count > WIDE_GPU_MAX_BATCH_SIZE ||
      !Number.isInteger(physicalIndex) || physicalIndex < 0 || physicalIndex >= count)
    throw new RangeError("wide GPU physical candidate index is outside its batch");
  if (idMode || count !== WIDE_GPU_MAX_BATCH_SIZE) return physicalIndex;
  return (physicalIndex & 0x00f00) |
    ((physicalIndex & 0x000ff) << 12) |
    ((physicalIndex >> 12) & 0x000ff);
}

/** Only retain useful long-program winners; outcome totals remain exhaustive. */
export function shouldRecordWideWinner(outputScore, effectiveLength) {
  const score = typeof outputScore === "bigint" ? outputScore : BigInt(outputScore);
  if (score < 0n || !Number.isInteger(effectiveLength) || effectiveLength < 1 || effectiveLength > 16)
    throw new RangeError("wide winner score or effective length is invalid");
  return effectiveLength < 7 || score > 15n;
}

/** Find the shortest effective length represented by any ID in a half-open interval. */
export function minimumWideGpuEffectiveLength(startId, endId) {
  const start = BigInt(startId);
  const end = BigInt(endId);
  if (start < 0n || end <= start || end > (1n << 64n))
    throw new RangeError("wide GPU interval must be a non-empty uint64 range");
  if (start === 0n) return 1;
  // A candidate has effective length 16-k exactly when its ID has at least k
  // trailing zero nibbles. The first multiple of 16^k in the interval proves
  // whether that length or a shorter one can occur. Check the largest k first.
  for (let zeroNibbles = 15; zeroNibbles >= 1; zeroNibbles--) {
    const stride = 1n << BigInt(4 * zeroNibbles);
    const firstMultiple = ((start + stride - 1n) / stride) * stride;
    if (firstMultiple < end) return 16 - zeroNibbles;
  }
  return 16;
}

/**
 * Return true only when a batch cannot add or tie any retained per-length
 * winner. Tile maxima are exact maxima over halted scores for each effective
 * length, so a strict loss to an existing winner proves every candidate loses.
 * Long programs with scores <= 15 are intentionally omitted by the existing
 * winner policy and are safe to ignore even when no bucket exists yet.
 */
export function canSkipWideGpuCompaction(bestByLength, winnersByLength, minimumEffectiveLength = 1) {
  if (!bestByLength || bestByLength.length < 16 || !winnersByLength ||
      typeof winnersByLength !== "object" || Array.isArray(winnersByLength) ||
      !Number.isInteger(minimumEffectiveLength) || minimumEffectiveLength < 1 || minimumEffectiveLength > 16)
    throw new TypeError("wide GPU compaction skip check requires sixteen maxima, winner buckets, and a valid minimum length");
  for (let index = 0; index < 16; index++) {
    const score = bestByLength[index];
    if (!Number.isInteger(score) || score < 0 || score > 16383)
      throw new RangeError("wide GPU score maxima must be packed output scores");
    const effectiveLength = index + 1;
    if (effectiveLength < minimumEffectiveLength) continue;
    if (effectiveLength >= 7 && score <= 15) continue;
    const bucket = winnersByLength[String(effectiveLength)];
    if (!bucket || bucket.bestScore === null || bucket.bestScore === undefined ||
        BigInt(score) >= BigInt(bucket.bestScore)) return false;
  }
  return true;
}

/** Calculate the maximum scratch allocations for one bounded candidate batch. */
export function wideGpuBatchLayout(count, includeTileMaxRounds = false) {
  if (!Number.isInteger(count) || count < 1 || count > WIDE_GPU_MAX_BATCH_SIZE)
    throw new RangeError(`wide GPU batch count must be from 1 through ${WIDE_GPU_MAX_BATCH_SIZE}`);
  const tileCount = Math.ceil(count / WIDE_GPU_TILE_SIZE);
  return {
    count,
    tileCount,
    candidateBytes: count * WORD_BYTES,
    summaryBytes: tileCount * (includeTileMaxRounds ? WIDE_GPU_PROFILE_SUMMARY_WORDS_PER_TILE : WIDE_GPU_SUMMARY_WORDS_PER_TILE) * WORD_BYTES,
    scanBytes: (tileCount * 2 + 1) * WORD_BYTES,
    compactBytes: count * 2 * WORD_BYTES,
  };
}

/** Merge each tile's [5 outcomes, 16 maxima, profiling-only max rounds]. */
export function mergeWideGpuTileSummaries(words, tileCount, includeTileMaxRounds = false) {
  const wordsPerTile = includeTileMaxRounds ? WIDE_GPU_PROFILE_SUMMARY_WORDS_PER_TILE : WIDE_GPU_SUMMARY_WORDS_PER_TILE;
  const requiredWords = tileCount * wordsPerTile;
  if (!Number.isInteger(tileCount) || tileCount < 1 || words.length < requiredWords)
    throw new RangeError("wide GPU tile summary buffer is shorter than its declared tile count");
  const outcomes = new Array(5).fill(0);
  const bestByLength = new Uint32Array(16);
  const tileMaxRounds = includeTileMaxRounds ? new Uint32Array(tileCount) : null;
  for (let tile = 0; tile < tileCount; tile++) {
    const base = tile * wordsPerTile;
    for (let status = 0; status < outcomes.length; status++) outcomes[status] += words[base + status];
    for (let length = 0; length < 16; length++)
      bestByLength[length] = Math.max(bestByLength[length], words[base + 5 + length]);
    if (tileMaxRounds) tileMaxRounds[tile] = words[base + 21];
  }
  return { outcomes, pendingCount: outcomes[4], bestByLength,
    ...(tileMaxRounds ? { tileMaxRounds } : {}) };
}

/** Decode a stable GPU compaction row without losing a wide candidate ID. */
export function decodeWideGpuCompactRecord(encodedIndex, packedResult, batchStart) {
  const candidateIndex = encodedIndex & 0x7fff_ffff;
  const fallback = (encodedIndex >>> 31) !== 0;
  const status = packedResult & 7;
  const outputScore = (packedResult >>> 3) & 16383;
  const effectiveLength = ((packedResult >>> 17) & 15) + 1;
  if (fallback ? status !== 2 : status !== 0)
    throw new Error(`wide GPU compacted ${fallback ? "fallback" : "winner"} with status ${status}`);
  return {
    candidateIndex,
    candidateId: BigInt(batchStart) + BigInt(candidateIndex),
    fallback,
    outputScore,
    effectiveLength,
  };
}

/**
 * Split a stable compaction into first-pass winners and unresolved IDs. Rows come in ID
 * order, so only the first MAX_LISTED_WINNERS per length and score are kept. `unlisted`
 * counts the rest.
 */
export function splitWideGpuCompactedRows(words, outputCount, batchStart) {
  if (!Number.isInteger(outputCount) || outputCount < 0 || words.length < outputCount * 2)
    throw new RangeError("wide GPU compacted buffer is shorter than its declared row count");
  const winners = [];
  const unresolved = [];
  const ties = new Map();
  let previousId = BigInt(batchStart) - 1n;
  for (let row = 0; row < outputCount; row++) {
    const item = decodeWideGpuCompactRecord(words[row * 2], words[row * 2 + 1], batchStart);
    if (item.candidateId <= previousId)
      throw new Error("WebGPU stable compaction returned candidate IDs out of order");
    previousId = item.candidateId;
    if (item.fallback) { unresolved.push(item); continue; }
    const key = item.outputScore * 17 + item.effectiveLength;
    const tied = (ties.get(key) ?? 0) + 1;
    ties.set(key, tied);
    if (tied <= MAX_LISTED_WINNERS) winners.push(item);
  }
  const unlisted = [...ties].filter(([, tied]) => tied > MAX_LISTED_WINNERS).map(([key, tied]) => ({
    effectiveLength: key % 17, outputScore: Math.floor(key / 17), count: tied - MAX_LISTED_WINNERS }));
  return { winners, unresolved, unlisted };
}

/** Merge independent per-effective-length maxima from bounded GPU passes. */
export function mergeWideGpuBestScores(...bestByLengthValues) {
  const bestByLength = new Uint32Array(16);
  for (const values of bestByLengthValues) {
    if (!values || values.length < 16) throw new RangeError("wide GPU maxima must contain sixteen lengths");
    for (let length = 0; length < 16; length++) bestByLength[length] = Math.max(bestByLength[length], values[length]);
  }
  return bestByLength;
}

/** Pack arbitrary 64-bit IDs for the indirect-ID GPU search binding. */
export function encodeWideGpuCandidateIds(ids) {
  const packed = new Uint32Array(ids.length * 2);
  for (let index = 0; index < ids.length; index++) {
    const id = BigInt(ids[index]);
    if (id < 0n || id >= (1n << 64n)) throw new RangeError("wide GPU candidate ID is outside uint64");
    packed[index * 2] = Number(id & 0xffff_ffffn);
    packed[index * 2 + 1] = Number(id >> 32n);
  }
  return packed;
}

/** Combine compacted result sets while carrying unresolved candidates forward. */
export function combineWideGpuPasses({ first, firstRows, second = null, secondRows = null, secondIds = [] }) {
  if (!first || first.counts?.length !== 5 || firstRows?.unresolved?.length !== first.pendingCount)
    throw new Error("wide GPU first pass has inconsistent unresolved accounting");
  let bestByLength = first.bestByLength;
  let terminalCounts = first.counts.slice(0, 4);
  let winners = [...firstRows.winners];
  let unlisted = [...(firstRows.unlisted ?? [])];
  let fallbacks = [];
  if (second) {
    if (!secondRows || second.counts?.length !== 5 || secondRows.unresolved.length !== second.pendingCount ||
        secondIds.length !== first.pendingCount)
      throw new Error("wide GPU second pass has inconsistent unresolved accounting");
    bestByLength = mergeWideGpuBestScores(first.bestByLength, second.bestByLength);
    terminalCounts = terminalCounts.map((count, index) => count + second.counts[index]);
    const remap = item => {
      if (!Number.isInteger(item.candidateIndex) || item.candidateIndex < 0 || item.candidateIndex >= secondIds.length)
        throw new RangeError("wide GPU second-pass compact index is outside the ID list");
      return { ...item, candidateId: BigInt(secondIds[item.candidateIndex]) };
    };
    winners.push(...secondRows.winners.map(remap));
    unlisted.push(...(secondRows.unlisted ?? []));
    fallbacks = secondRows.unresolved.map(remap);
  } else if (first.pendingCount !== 0) {
    throw new Error("wide GPU unresolved candidates require a second pass or exact fallback");
  }
  const wins = item => shouldRecordWideWinner(item.outputScore, item.effectiveLength) &&
    item.outputScore === bestByLength[item.effectiveLength - 1];
  unlisted = unlisted.filter(wins);
  winners = winners.filter(wins)
    .sort((left, right) => left.candidateId < right.candidateId ? -1 : left.candidateId > right.candidateId ? 1 : 0);
  return { bestByLength, terminalCounts, winners, unlisted, fallbacks, pendingCount: fallbacks.length };
}

/** Check cancellation at the pass boundary before submitting more GPU work. */
export async function runWideGpuSecondPass({ pendingCount, stopCheck, dispatch }) {
  if (pendingCount === 0) return { skipped: true };
  const stop = stopCheck();
  if (stop) return { stop };
  return { result: await dispatch() };
}
