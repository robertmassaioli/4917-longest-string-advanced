import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { WIDE_GPU_SECOND_PASS_BUDGET, combineWideGpuPasses, decodeWideGpuCompactRecord,
  encodeWideGpuCandidateIds, mergeWideGpuTileSummaries, runWideGpuSecondPass,
  splitWideGpuCompactedRows, shouldRecordWideWinner, canSkipWideGpuCompaction, wideGpuBatchLayout,
  minimumWideGpuEffectiveLength, wideGpuLogicalCandidateIndex, WIDE_GPU_MAX_BATCH_SIZE } from './wide-gpu-reduction.js';

test('long programs only retain winners with more than 15 output characters', () => {
  assert.equal(shouldRecordWideWinner(15, 7), false);
  assert.equal(shouldRecordWideWinner(16, 7), true);
  assert.equal(shouldRecordWideWinner(0n, 16), false);
  assert.equal(shouldRecordWideWinner(15n, 16), false);
  assert.equal(shouldRecordWideWinner(16n, 16), true);
  assert.equal(shouldRecordWideWinner(15, 6), true);
  assert.throws(() => shouldRecordWideWinner(-1, 7), RangeError);
});

test('wide GPU compaction skips only when every retained score strictly loses', () => {
  const maxima = new Uint32Array(16);
  maxima[0] = 0;
  maxima[1] = 8;
  maxima[6] = 15; // Excluded by the established long-program retention rule.
  const winners = {
    1: { bestScore: '1', winners: [{ id: '10' }] },
    2: { bestScore: '9', winners: [{ id: '11' }] },
    3: { bestScore: '1', winners: [{ id: '12' }] },
    4: { bestScore: '1', winners: [{ id: '13' }] },
    5: { bestScore: '1', winners: [{ id: '14' }] },
    6: { bestScore: '1', winners: [{ id: '15' }] },
  };
  assert.equal(canSkipWideGpuCompaction(maxima, winners), true);

  maxima[1] = 9; // Equal scores may add tied IDs and must be compacted.
  assert.equal(canSkipWideGpuCompaction(maxima, winners), false);
  maxima[1] = 10;
  assert.equal(canSkipWideGpuCompaction(maxima, winners), false);

  // A short effective-length zero-score halt is a reportable winner when its
  // bucket is absent, so an all-zero summary cannot be skipped initially.
  const zeroMaxima = new Uint32Array(16);
  assert.equal(canSkipWideGpuCompaction(zeroMaxima, {}), false);
  assert.equal(canSkipWideGpuCompaction(zeroMaxima, {
    1: { bestScore: '0', winners: [{ id: '12' }] },
    2: { bestScore: '0', winners: [{ id: '13' }] },
    3: { bestScore: '0', winners: [{ id: '14' }] },
    4: { bestScore: '0', winners: [{ id: '15' }] },
    5: { bestScore: '0', winners: [{ id: '16' }] },
    6: { bestScore: '0', winners: [{ id: '17' }] },
  }), false); // Equal zero scores may contribute additional tied IDs.

  // A deadbee prefix cannot contain programs shorter than seven nibbles, so
  // absent short-length buckets do not make its all-zero score summary ambiguous.
  assert.equal(canSkipWideGpuCompaction(zeroMaxima, {}, 7), true);
  // Effective length six remains possible under a prefix ending in zero. Even
  // with all shorter buckets established, a zero-score length-six halt can tie.
  assert.equal(canSkipWideGpuCompaction(zeroMaxima, {
    1: { bestScore: '1' }, 2: { bestScore: '1' }, 3: { bestScore: '1' },
    4: { bestScore: '1' }, 5: { bestScore: '1' },
  }, 6), false);
  assert.throws(() => canSkipWideGpuCompaction(zeroMaxima, {}, 0), TypeError);
  assert.throws(() => canSkipWideGpuCompaction(zeroMaxima, {}, 17), TypeError);
  assert.throws(() => canSkipWideGpuCompaction(new Uint32Array(15), {}), TypeError);
});

test('wide GPU interval minimum effective length respects prefix and range boundaries', () => {
  const suffixSize = 1n << 36n;
  const deadbee = 0xdead_bee0_0000_0000n;
  assert.equal(minimumWideGpuEffectiveLength(deadbee, deadbee + suffixSize), 7);
  const prefixEndingInZero = 0x1234_5600_0000_0000n;
  assert.equal(minimumWideGpuEffectiveLength(prefixEndingInZero, prefixEndingInZero + suffixSize), 6);
  assert.equal(minimumWideGpuEffectiveLength(0n, 1n), 1);
  assert.equal(minimumWideGpuEffectiveLength(1n, 16n), 16);
  assert.equal(minimumWideGpuEffectiveLength(16n, 17n), 15);
  assert.throws(() => minimumWideGpuEffectiveLength(1n, 1n), RangeError);
  assert.throws(() => minimumWideGpuEffectiveLength(0n, (1n << 64n) + 1n), RangeError);
});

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
  assert.equal(wideGpuBatchLayout(1_048_576, true).summaryBytes, 4096 * 22 * 4);
  assert.equal(max.scanBytes, (4096 * 2 + 1) * 4);
  assert.equal(max.compactBytes, 8 * 1024 * 1024);
  assert.throws(() => wideGpuBatchLayout(0), RangeError);
  assert.throws(() => wideGpuBatchLayout(1_048_577), RangeError);
});

test('full wide GPU lane permutation is bijective, covers every candidate, and preserves stable IDs', async () => {
  const count = WIDE_GPU_MAX_BATCH_SIZE;
  const seen = new Uint8Array(count);
  const startId = 0xdead_bee0_1234_0000n;
  const ids = new Set();
  for (let physical = 0; physical < count; physical++) {
    const logical = wideGpuLogicalCandidateIndex(physical, count);
    assert.ok(logical >= 0 && logical < count);
    assert.equal(seen[logical], 0, `logical candidate ${logical} is mapped more than once`);
    seen[logical] = 1;
    ids.add((startId + BigInt(logical)).toString());
  }
  assert.equal(seen.reduce((sum, value) => sum + value, 0), count);
  assert.equal(ids.size, count);
  assert.ok(ids.has(startId.toString()));
  assert.ok(ids.has((startId + BigInt(count - 1)).toString()));

  // A partial batch and explicit-ID mode retain physical order exactly.
  for (const physical of [0, 1, 255, 256, 1023])
    assert.equal(wideGpuLogicalCandidateIndex(physical, 1024), physical);
  for (const physical of [0, 1, 255, 256, count - 1])
    assert.equal(wideGpuLogicalCandidateIndex(physical, count, true), physical);
  assert.throws(() => wideGpuLogicalCandidateIndex(count, count), RangeError);

  const shader = await readFile(fileURLToPath(new URL('./solver-search-wide-tiled.wgsl', import.meta.url)), 'utf8');
  assert.match(shader, /search_params\.count == 1048576u && search_params\.id_mode == 0u/);
  assert.match(shader, /candidate_index = permute_full_batch_index\(index\)/);
  assert.match(shader, /candidate_results\[candidate_index\]/);
});

test('wide GPU tile summary merges outcomes, sixteen maxima, and round diagnostics', () => {
  const words = new Uint32Array(2 * 22);
  words.set([3, 10, 20, 4, 2], 0);
  words[5] = 1;
  words[6] = 10;
  words[20] = 42;
  words[21] = 40;
  words.set([7, 11, 9, 1, 5], 22);
  words[22 + 5] = 2;
  words[22 + 6] = 8;
  words[22 + 20] = 99;
  words[43] = 60;
  const result = mergeWideGpuTileSummaries(words, 2, true);
  assert.deepEqual(result.outcomes, [10, 21, 29, 5, 7]);
  assert.equal(result.pendingCount, 7);
  assert.equal(result.bestByLength[0], 2);
  assert.equal(result.bestByLength[1], 10);
  assert.equal(result.bestByLength[15], 99);
  assert.deepEqual(result.tileMaxRounds, new Uint32Array([40, 60]));
  assert.throws(() => mergeWideGpuTileSummaries(new Uint32Array(21), 1, true), RangeError);
});

test('wide GPU compact records preserve stable local offsets and unsigned 64-bit IDs', () => {
  const base = 0x8000_0000_ffff_fffen;
  const winner = decodeWideGpuCompactRecord(3, 0 | (42 << 3) | (15 << 17), base);
  assert.deepEqual(winner, {
    candidateIndex: 3,
    candidateId: 0x8000_0001_0000_0001n,
    fallback: false,
    outputScore: 42,
    effectiveLength: 16,
  });
  const fallback = decodeWideGpuCompactRecord((1 << 31) | 255, 2 | (7 << 17), base);
  assert.equal(fallback.candidateIndex, 255);
  assert.equal(fallback.candidateId, 0x8000_0001_0000_00fdn);
  assert.equal(fallback.fallback, true);
  assert.equal(fallback.effectiveLength, 8);
  assert.throws(() => decodeWideGpuCompactRecord(1 << 31, 0, base), /fallback with status/);
  assert.throws(() => decodeWideGpuCompactRecord(1, 1, base), /winner with status/);
  const last = decodeWideGpuCompactRecord(3, 0 | (1 << 3) | (15 << 17), (1n << 64n) - 4n);
  assert.equal(last.candidateId, (1n << 64n) - 1n);
});

test('wide GPU second-pass budget and packed score range cover 4,096 steps', () => {
  assert.equal(WIDE_GPU_SECOND_PASS_BUDGET, 4096);
  const packed = 0 | (8192 << 3) | (15 << 17);
  assert.deepEqual(decodeWideGpuCompactRecord(0, packed, 0n), {
    candidateIndex: 0, candidateId: 0n, fallback: false, outputScore: 8192, effectiveLength: 16,
  });
});

test('wide GPU shader compares whole states at jumps back, without a step budget', async () => {
  const shader = await readFile(fileURLToPath(new URL('./solver-search-wide-tiled.wgsl', import.meta.url)), 'utf8');
  assert.equal(shader.match(/advance\(&s, &output_lo, &output_hi\)/g).length, 2);
  assert.equal(shader.match(/if \(s\.pc <= before\) \{/g).length, 2);
  assert.equal(shader.match(/same\(s, saved\) \|\| same\(s, older\) \|\| same\(s, oldest\)/g).length, 2);
  assert.doesNotMatch(shader, /budget = min\(search_params\.budget/);
  assert.match(shader, /search_params\.id_mode != 0u/);
  assert.match(shader, /length_index >= 6u && output_score <= 15u/);
  const worker = await readFile(fileURLToPath(new URL('./evaluator-worker.js', import.meta.url)), 'utf8');
  const wideWorker = worker.slice(worker.indexOf('async function solveAssignedUnitGpuWide'),
    worker.indexOf('async function solveAssignedUnitGpu('));
  assert.doesNotMatch(wideWorker, /evaluateWasmCandidate/);
  assert.match(wideWorker, /pendingCount !== 0/);
});

test('second pass resolves only compacted IDs, retains exact fallback, and preserves 64-bit carry', () => {
  const base = 0x8000_0000_ffff_fffen;
  const firstWords = new Uint32Array([
    (1 << 31) | 1, 2 | (5 << 17),
    (1 << 31) | 3, 2 | (6 << 17),
  ]);
  const firstRows = splitWideGpuCompactedRows(firstWords, 2, base);
  assert.deepEqual(firstRows.unresolved.map(row => row.candidateId), [
    0x8000_0000_ffff_ffffn, 0x8000_0001_0000_0001n,
  ]);
  const secondIds = firstRows.unresolved.map(row => row.candidateId);
  const secondSummary = {
    counts: [0, 1, 0, 0, 1], pendingCount: 1,
    bestByLength: new Uint32Array(16),
  };
  secondSummary.bestByLength[15] = 8192;
  const secondRows = splitWideGpuCompactedRows(new Uint32Array([
    0, 0 | (8192 << 3) | (15 << 17),
    (1 << 31) | 1, 2 | (15 << 17),
  ]), 2, 0n);
  const combined = combineWideGpuPasses({
    first: { counts: [0, 0, 0, 0, 2], pendingCount: 2, bestByLength: new Uint32Array(16) },
    firstRows, second: secondSummary, secondRows, secondIds,
  });
  assert.deepEqual(combined.terminalCounts, [0, 1, 0, 0]);
  assert.equal(combined.winners.length, 1);
  assert.equal(combined.winners[0].candidateId, secondIds[0]);
  assert.equal(combined.winners[0].outputScore, 8192);
  assert.deepEqual(combined.fallbacks.map(row => row.candidateId), [secondIds[1]]);
  const packedIds = encodeWideGpuCandidateIds([0xffff_ffff_ffff_ffffn, 0x8000_0001_0000_0001n]);
  assert.deepEqual(Array.from(packedIds), [0xffff_ffff, 0xffff_ffff, 1, 0x8000_0001]);
  assert.throws(() => encodeWideGpuCandidateIds([1n << 64n]), RangeError);
});

test('ties across passes and batches remain winners at their effective lengths', () => {
  const firstRows = { winners: [
    { candidateIndex: 2, candidateId: 100n, fallback: false, outputScore: 16, effectiveLength: 8 },
    { candidateIndex: 3, candidateId: 101n, fallback: false, outputScore: 16, effectiveLength: 9 },
  ], unresolved: [
    { candidateIndex: 4, candidateId: 102n, fallback: true, outputScore: 0, effectiveLength: 8 },
  ] };
  const secondRows = { winners: [
    { candidateIndex: 0, candidateId: 0n, fallback: false, outputScore: 16, effectiveLength: 8 },
  ], unresolved: [] };
  const firstBest = new Uint32Array(16); firstBest[7] = 16; firstBest[8] = 16;
  const secondBest = new Uint32Array(16); secondBest[7] = 16;
  const combined = combineWideGpuPasses({
    first: { counts: [0, 2, 0, 0, 1], pendingCount: 1, bestByLength: firstBest }, firstRows,
    second: { counts: [0, 1, 0, 0, 0], pendingCount: 0, bestByLength: secondBest },
    secondRows, secondIds: [102n],
  });
  assert.deepEqual(combined.winners.map(row => row.candidateId), [100n, 101n, 102n]);
  assert.equal(combined.pendingCount, 0);
  assert.deepEqual(Array.from(combined.bestByLength.slice(7, 9)), [16, 16]);
});

test('GPU winner merge omits short-output long-program rows but keeps shorter-program winners', () => {
  const winners = [
    { candidateIndex: 0, candidateId: 10n, fallback: false, outputScore: 15, effectiveLength: 7 },
    { candidateIndex: 1, candidateId: 11n, fallback: false, outputScore: 16, effectiveLength: 7 },
    { candidateIndex: 2, candidateId: 12n, fallback: false, outputScore: 1, effectiveLength: 6 },
  ];
  const best = new Uint32Array(16); best[5] = 1; best[6] = 16;
  const merged = combineWideGpuPasses({
    first: { counts: [0, 3, 0, 0, 0], pendingCount: 0, bestByLength: best },
    firstRows: { winners, unresolved: [] },
  });
  assert.deepEqual(merged.winners.map(row => row.candidateId), [11n, 12n]);
  assert.deepEqual(merged.terminalCounts, [0, 3, 0, 0]);
});

test('cancellation at the pass boundary prevents the second GPU dispatch', async () => {
  let dispatched = false;
  const result = await runWideGpuSecondPass({ pendingCount: 2, stopCheck: () => 'cancelled',
    dispatch: async () => { dispatched = true; return {}; } });
  assert.deepEqual(result, { stop: 'cancelled' });
  assert.equal(dispatched, false);
  const skipped = await runWideGpuSecondPass({ pendingCount: 0, stopCheck: () => null,
    dispatch: async () => { dispatched = true; } });
  assert.deepEqual(skipped, { skipped: true });
  assert.equal(dispatched, false);
});

test('a batch lists the 1,000 lowest ties per length and counts the others', () => {
  const rows = [];
  for (let index = 0; index < 1500; index++) rows.push(index, 0 | (40 << 3) | (15 << 17));
  rows.push(1500, 0 | (40 << 3) | (14 << 17));
  const firstRows = splitWideGpuCompactedRows(new Uint32Array(rows), 1501, 100n);
  assert.equal(firstRows.winners.length, 1001);
  assert.deepEqual(firstRows.unlisted, [{ effectiveLength: 16, outputScore: 40, count: 500 }]);
  const best = new Uint32Array(16); best[15] = 40; best[14] = 40;
  const first = { counts: [0, 1501, 0, 0, 0], pendingCount: 0, bestByLength: best };
  const combined = combineWideGpuPasses({ first, firstRows });
  assert.deepEqual(combined.unlisted, firstRows.unlisted);
  assert.deepEqual(combined.winners.filter(row => row.effectiveLength === 16).map(row => row.candidateId),
    Array.from({ length: 1000 }, (_, index) => 100n + BigInt(index)));
});
