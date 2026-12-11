import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeWideGpuCompactRecord, mergeWideGpuTileSummaries, wideGpuBatchLayout } from './wide-gpu-reduction.js';

test('wide GPU batch scratch layout is bounded and accounts for partial tiles', () => {
  assert.deepEqual(wideGpuBatchLayout(1), {
    count: 1, tileCount: 1, candidateBytes: 4, summaryBytes: 84, scanBytes: 12, compactBytes: 8,
  });
  assert.equal(wideGpuBatchLayout(256).tileCount, 1);
  assert.equal(wideGpuBatchLayout(257).tileCount, 2);
  const max = wideGpuBatchLayout(1_048_576);
  assert.equal(max.tileCount, 4096);
  assert.equal(max.candidateBytes, 4 * 1024 * 1024);
  assert.equal(max.summaryBytes, 4096 * 21 * 4);
  assert.equal(max.scanBytes, (4096 * 2 + 1) * 4);
  assert.equal(max.compactBytes, 8 * 1024 * 1024);
  assert.throws(() => wideGpuBatchLayout(0), RangeError);
  assert.throws(() => wideGpuBatchLayout(1_048_577), RangeError);
});

test('wide GPU tile summary merges all outcomes and sixteen independent maxima', () => {
  const words = new Uint32Array(2 * 21);
  words.set([3, 10, 20, 4, 2], 0);
  words[5] = 1;
  words[6] = 10;
  words[20] = 42;
  words.set([7, 11, 9, 1, 5], 21);
  words[21 + 5] = 2;
  words[21 + 6] = 8;
  words[21 + 20] = 99;
  const result = mergeWideGpuTileSummaries(words, 2);
  assert.deepEqual(result.outcomes, [10, 21, 29, 5, 7]);
  assert.equal(result.pendingCount, 7);
  assert.equal(result.bestByLength[0], 2);
  assert.equal(result.bestByLength[1], 10);
  assert.equal(result.bestByLength[15], 99);
  assert.throws(() => mergeWideGpuTileSummaries(new Uint32Array(20), 1), RangeError);
});

test('wide GPU compact records preserve stable local offsets and unsigned 64-bit IDs', () => {
  const base = 0x8000_0000_ffff_fffen;
  const winner = decodeWideGpuCompactRecord(3, 0 | (42 << 3) | (15 << 13), base);
  assert.deepEqual(winner, {
    candidateIndex: 3,
    candidateId: 0x8000_0001_0000_0001n,
    fallback: false,
    outputScore: 42,
    effectiveLength: 16,
  });
  const fallback = decodeWideGpuCompactRecord((1 << 31) | 255, 2 | (7 << 13), base);
  assert.equal(fallback.candidateIndex, 255);
  assert.equal(fallback.candidateId, 0x8000_0001_0000_00fdn);
  assert.equal(fallback.fallback, true);
  assert.equal(fallback.effectiveLength, 8);
  assert.throws(() => decodeWideGpuCompactRecord(1 << 31, 0, base), /fallback with status/);
  assert.throws(() => decodeWideGpuCompactRecord(1, 1, base), /winner with status/);
});
