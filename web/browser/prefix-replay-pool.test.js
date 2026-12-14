import assert from "node:assert/strict";
import test from "node:test";
import { combineU64Words, partitionPrefixReplayInterval, pendingPrefixReplayBlockIndexes,
  prefixReplayFreeSuffixNibbles, prefixReplaySummaryToPartial, splitU64Words,
  takeNextPrefixReplayBlockIndex } from "./prefix-replay-pool.js";
import { mergeUnitResults } from "./cpu-worker-pool.js";

const prefixStart = 0xdeadbee;
const base = BigInt(prefixStart) << 36n;
const assignment = { protocolVersion: 3, jobId: "job", campaignId: "campaign", runId: "run", length: 16,
  interval: { startId: base.toString(), endId: (base + (1n << 36n)).toString() },
  lease: { generation: "9" }, evaluator: { semanticsRevision: "sem-v1", buildId: "test-build" } };

test("aligned suffix blocks cover a complete 7+9 assignment exactly", () => {
  const blocks = partitionPrefixReplayInterval(assignment.interval, 5);
  assert.equal(blocks.length, 65_536);
  assert.equal(blocks[0].interval.startId, assignment.interval.startId);
  assert.equal(blocks.at(-1).interval.endId, assignment.interval.endId);
  assert.equal(blocks.reduce((sum, block) => sum + BigInt(block.interval.endId) - BigInt(block.interval.startId), 0n), 1n << 36n);
  for (const block of blocks) {
    assert.equal(BigInt(block.suffixStart) % (1n << 20n), 0n);
    assert.equal(BigInt(block.interval.endId) - BigInt(block.interval.startId), 1n << 20n);
  }
  assert.throws(() => partitionPrefixReplayInterval({ startId: (base + 1n).toString(), endId: (base + 16n).toString() }, 1), /align/);
  assert.throws(() => partitionPrefixReplayInterval({ startId: (base + (1n << 36n) - 32n).toString(), endId: (base + (1n << 36n) + 16n).toString() }, 1), /stay within/);
});

test("resume scheduling retains completed blocks and queues only outstanding work", () => {
  assert.deepEqual(pendingPrefixReplayBlockIndexes(6, new Set([0, 2, 5])), [1, 3, 4]);
  assert.deepEqual(pendingPrefixReplayBlockIndexes(3, []), [0, 1, 2]);
  assert.throws(() => pendingPrefixReplayBlockIndexes(2, [2]), /outside/);
});

test("calibration and scheduling use the same block size for each selected worker count", () => {
  assert.equal(prefixReplayFreeSuffixNibbles(1), 6);
  assert.equal(prefixReplayFreeSuffixNibbles(2), 5);
  assert.equal(prefixReplayFreeSuffixNibbles(8), 5);
});

test("pause, stop, and deadline end dispatch at block boundaries; resume queues the rest", () => {
  const queue = [2, 3];
  assert.deepEqual(takeNextPrefixReplayBlockIndex(queue, { pauseRequested: true }), { reason: "paused", index: null });
  assert.deepEqual(takeNextPrefixReplayBlockIndex(queue, { stopRequested: true }), { reason: "stopped", index: null });
  assert.deepEqual(takeNextPrefixReplayBlockIndex(queue, { deadlineEpochMs: 99, now: 100 }), { reason: "expired", index: null });
  assert.deepEqual(queue, [2, 3], "a stopped scheduler leaves unstarted blocks for resume");
  assert.deepEqual(takeNextPrefixReplayBlockIndex(queue), { reason: null, index: 2 });
  assert.deepEqual(pendingPrefixReplayBlockIndexes(4, new Set([0, 1])), [2, 3]);
});

test("summary adapter preserves protocol identity and all tied winners across partial blocks", () => {
  // Two blocks each contain one tied winner with the same best score.
  const aStart = base.toString(), aEnd = (base + 16n).toString();
  const bStart = aEnd, bEnd = (base + 32n).toString();
  const create = (start, end, id) => {
    const words = new Uint32Array(256);
    const offset = 15 * 16;
    words[offset] = 16;
    words[offset + 14] = 16;
    words[offset + 10] = 1;
    words[offset + 8] = 32;
    const partial = prefixReplaySummaryToPartial(assignment, { startId: start, endId: end }, words, { "16": [id] });
    return partial;
  };
  const tieAssignment = { ...assignment, interval: { startId: aStart, endId: bEnd } };
  const merged = mergeUnitResults(tieAssignment, [create(bStart, bEnd, (base + 20n).toString()),
    create(aStart, aEnd, (base + 4n).toString())]);
  assert.equal(merged.protocolVersion, 3);
  assert.deepEqual(merged.outcomes, { halted: "32", cycled: "0", pruned: "0", errors: "0" });
  assert.deepEqual(merged.winnersByLength, { "16": { bestScore: "32", winners: [{ id: (base + 4n).toString() }, { id: (base + 20n).toString() }] } });
  assert.equal(combineU64Words(...splitU64Words((1n << 63n) + 17n)), (1n << 63n) + 17n);
});
