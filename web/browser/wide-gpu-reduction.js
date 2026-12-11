export const WIDE_GPU_TILE_SIZE = 256;
export const WIDE_GPU_SUMMARY_WORDS_PER_TILE = 21;
export const WIDE_GPU_MAX_BATCH_SIZE = 1_048_576;
const WORD_BYTES = Uint32Array.BYTES_PER_ELEMENT;

/** Calculate the maximum scratch allocations for one bounded candidate batch. */
export function wideGpuBatchLayout(count) {
  if (!Number.isInteger(count) || count < 1 || count > WIDE_GPU_MAX_BATCH_SIZE)
    throw new RangeError(`wide GPU batch count must be from 1 through ${WIDE_GPU_MAX_BATCH_SIZE}`);
  const tileCount = Math.ceil(count / WIDE_GPU_TILE_SIZE);
  return {
    count,
    tileCount,
    candidateBytes: count * WORD_BYTES,
    summaryBytes: tileCount * WIDE_GPU_SUMMARY_WORDS_PER_TILE * WORD_BYTES,
    scanBytes: (tileCount * 2 + 1) * WORD_BYTES,
    compactBytes: count * 2 * WORD_BYTES,
  };
}

/** Merge each tile's [pruned, halted, cycled, errors, unresolved, 16 maxima]. */
export function mergeWideGpuTileSummaries(words, tileCount) {
  const requiredWords = tileCount * WIDE_GPU_SUMMARY_WORDS_PER_TILE;
  if (!Number.isInteger(tileCount) || tileCount < 1 || words.length < requiredWords)
    throw new RangeError("wide GPU tile summary buffer is shorter than its declared tile count");
  const outcomes = new Array(5).fill(0);
  const bestByLength = new Uint32Array(16);
  for (let tile = 0; tile < tileCount; tile++) {
    const base = tile * WIDE_GPU_SUMMARY_WORDS_PER_TILE;
    for (let status = 0; status < outcomes.length; status++) outcomes[status] += words[base + status];
    for (let length = 0; length < 16; length++)
      bestByLength[length] = Math.max(bestByLength[length], words[base + 5 + length]);
  }
  return { outcomes, pendingCount: outcomes[4], bestByLength };
}

/** Decode a stable GPU compaction row without losing a wide candidate ID. */
export function decodeWideGpuCompactRecord(encodedIndex, packedResult, batchStart) {
  const candidateIndex = encodedIndex & 0x7fff_ffff;
  const fallback = (encodedIndex >>> 31) !== 0;
  const status = packedResult & 7;
  const outputScore = (packedResult >>> 3) & 1023;
  const effectiveLength = ((packedResult >>> 13) & 15) + 1;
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
