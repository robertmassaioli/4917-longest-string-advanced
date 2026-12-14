import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { combineU64Words, prefixReplaySummaryToPartial, splitU64Words } from "./prefix-replay-pool.js";

const nodePrefixModulePath = fileURLToPath(new URL("../local/wasm/prefix-replay.js", import.meta.url));
test("prefix summary adapter matches direct prefix replay C ABI on a fixture block",
  { skip: !existsSync(nodePrefixModulePath) }, async () => {
  const { default: createPrefixReplay } = await import(nodePrefixModulePath);
  const Module = await createPrefixReplay();
  const prefixId = 0x18ae41f;
  const suffixStart = 0n;
  const freeSuffixNibbles = 1;
  const interval = { startId: (BigInt(prefixId) << 36n).toString(),
    endId: ((BigInt(prefixId) << 36n) + 16n).toString() };
  const [low, high] = splitU64Words(suffixStart);
  const handle = Module._i4917_prefix_replay_create(prefixId, low, high, freeSuffixNibbles);
  assert.ok(handle);
  const summaryPtr = Module._malloc(16 * 16 * Uint32Array.BYTES_PER_ELEMENT);
  const winnerPtr = Module._malloc(8192 * 2 * Uint32Array.BYTES_PER_ELEMENT);
  try {
    assert.equal(Module._i4917_prefix_replay_run(handle), 1);
    assert.equal(Module._i4917_prefix_replay_summary(handle, summaryPtr, 256), 1);
    const directSummary = new Uint32Array(Module.HEAPU8.buffer, summaryPtr, 256).slice();
    const winners = Object.create(null);
    for (let index = 0; index < 16; index++) {
      const offset = index * 16;
      const count = combineU64Words(directSummary[offset + 10], directSummary[offset + 11]);
      if (!count) continue;
      const copied = Module._i4917_prefix_replay_copy_winners(handle, index + 1, 0, 0, winnerPtr, 8192);
      assert.equal(BigInt(copied), count);
      const pairs = new Uint32Array(Module.HEAPU8.buffer, winnerPtr, copied * 2);
      winners[String(index + 1)] = Array.from({ length: copied }, (_, row) =>
        combineU64Words(pairs[row * 2], pairs[row * 2 + 1]).toString());
    }
    const assignment = { protocolVersion: 3, jobId: "fixture-job", campaignId: "fixture-campaign", length: 16,
      lease: { generation: "1" }, evaluator: { semanticsRevision: "sem-v1", buildId: "fixture" } };
    const adapted = prefixReplaySummaryToPartial(assignment, interval, directSummary, winners);
    const covered = Object.values(adapted.result.outcomes).reduce((sum, value) => sum + BigInt(value), 0n);
    assert.equal(covered, 16n);
    for (let index = 0; index < 16; index++) {
      const offset = index * 16;
      assert.equal(BigInt(adapted.result.outcomes.halted) + BigInt(adapted.result.outcomes.cycled) +
        BigInt(adapted.result.outcomes.pruned) + BigInt(adapted.result.outcomes.errors), 16n);
      const key = String(index + 1);
      assert.equal(adapted.result.winnersByLength[key]?.winners.length ?? 0,
        Number(combineU64Words(directSummary[offset + 10], directSummary[offset + 11])));
    }
    assert.equal(adapted.chunkInterval.startId, interval.startId);
    assert.equal(adapted.chunkInterval.endId, interval.endId);
  } finally {
    Module._free(winnerPtr);
    Module._free(summaryPtr);
    Module._i4917_prefix_replay_destroy(handle);
  }
});
