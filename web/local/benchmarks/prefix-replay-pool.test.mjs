import test from "node:test";
import assert from "node:assert/strict";
import createPrefixReplay from "../wasm/prefix-replay.js";
import { createPrefixReplayPool, mergePrefixReplayResults } from "./prefix-replay-pool.mjs";

const u64 = (lo, hi) => (BigInt(hi) << 32n) | BigInt(lo);

async function direct(job) {
  const wasm = await createPrefixReplay();
  const start = BigInt(job.suffixStart);
  const handle = wasm._i4917_prefix_replay_create(job.prefixId,
    Number(start & 0xffffffffn), Number(start >> 32n), job.freeSuffixNibbles);
  if (!handle) throw new Error("direct WASM rejected block");
  const summaryPtr = wasm._malloc(16 * 16 * 4);
  const copyPtr = wasm._malloc(4096 * 8);
  try {
    assert.equal(wasm._i4917_prefix_replay_run(handle), 1);
    assert.equal(wasm._i4917_prefix_replay_summary(handle, summaryPtr, 256), 1);
    const words = new Uint32Array(wasm.HEAPU8.buffer, summaryPtr, 256);
    const buckets = [];
    const winnersByLength = {};
    for (let i = 0; i < 16; i++) {
      const at = i * 16;
      const bucket = {
        length: i + 1,
        halted: u64(words[at], words[at + 1]).toString(),
        cycled: u64(words[at + 2], words[at + 3]).toString(),
        pruned: u64(words[at + 4], words[at + 5]).toString(),
        errors: u64(words[at + 6], words[at + 7]).toString(),
        bestScore: u64(words[at + 8], words[at + 9]).toString(),
        winnerCount: u64(words[at + 10], words[at + 11]).toString(),
        firstWinner: u64(words[at + 12], words[at + 13]).toString(),
        totalIds: u64(words[at + 14], words[at + 15]).toString(),
      };
      buckets.push(bucket);
      const count = BigInt(bucket.winnerCount);
      if (!count) continue;
      const winners = [];
      for (let offset = 0n; offset < count; offset += 4096n) {
        const copied = wasm._i4917_prefix_replay_copy_winners(handle, bucket.length,
          Number(offset & 0xffffffffn), Number(offset >> 32n), copyPtr, 4096);
        const data = new Uint32Array(wasm.HEAPU8.buffer, copyPtr, copied * 2);
        for (let n = 0; n < copied; n++) winners.push(u64(data[n * 2], data[n * 2 + 1]).toString());
      }
      winnersByLength[String(bucket.length)] = { bestScore: bucket.bestScore, winners };
    }
    return { buckets, winnersByLength };
  } finally {
    wasm._free(copyPtr);
    wasm._free(summaryPtr);
    wasm._i4917_prefix_replay_destroy(handle);
  }
}

function jobsFor(parent) {
  const shardSize = 1n << BigInt(4 * parent.shardFreeSuffixNibbles);
  const count = 1n << BigInt(4 * (parent.freeSuffixNibbles - parent.shardFreeSuffixNibbles));
  return Array.from({ length: Number(count) }, (_, i) => ({
    prefixId: parent.prefixId,
    suffixStart: (BigInt(parent.suffixStart) + BigInt(i) * shardSize).toString(),
    freeSuffixNibbles: parent.shardFreeSuffixNibbles,
  }));
}

test("pool validates aligned blocks and domain boundaries", async () => {
  const pool = await createPrefixReplayPool(1);
  try {
    await assert.rejects(pool.run([{ prefixId: 1, suffixStart: "1", freeSuffixNibbles: 1 }]), /aligned/);
    await assert.rejects(pool.run([{ prefixId: 1, suffixStart: (1n << 36n).toString(), freeSuffixNibbles: 0 }]), /inside/);
    assert.equal((await pool.run([{ prefixId: 0x0fffffff, suffixStart: (0xfffffff00n).toString(), freeSuffixNibbles: 2 }])).length, 1);
  } finally { await pool.close(); }
});

test("one-worker pool exactly matches direct prefix replay for edge prefixes", async () => {
  const cases = [
    { prefixId: 0x00000000, suffixStart: "0", freeSuffixNibbles: 2 },
    { prefixId: 0x08000000, suffixStart: "0", freeSuffixNibbles: 2 },
    { prefixId: 0x0fffffff, suffixStart: "68719476480", freeSuffixNibbles: 2 },
  ];
  const pool = await createPrefixReplayPool(1);
  try {
    for (const job of cases) {
      const directResult = await direct(job);
      const pooled = mergePrefixReplayResults(await pool.run([job]));
      assert.deepEqual(pooled, directResult, `prefix ${job.prefixId.toString(16)}`);
    }
  } finally { await pool.close(); }
});

test("cross-shard tied winners merge exactly across all suffix shards", async () => {
  const parent = { prefixId: 0x038af000, suffixStart: "0", freeSuffixNibbles: 2, shardFreeSuffixNibbles: 1 };
  const whole = await direct(parent);
  const jobs = jobsFor(parent);
  const pool = await createPrefixReplayPool(4);
  try {
    const merged = mergePrefixReplayResults(await pool.run(jobs));
    assert.deepEqual(merged, whole);
    const totalHalted = merged.buckets.reduce((sum, bucket) => sum + BigInt(bucket.halted), 0n);
    assert.equal(totalHalted, 256n);
    assert.equal(merged.buckets[3].bestScore, "32");
    assert.equal(merged.buckets[3].winnerCount, "1");
    assert.equal(merged.buckets[14].winnerCount, "15");
    assert.equal(merged.buckets[15].winnerCount, "240");
    for (const length of [4, 15, 16]) {
      const ids = merged.winnersByLength[String(length)].winners.map(BigInt);
      assert.deepEqual(ids, [...ids].sort((a, b) => a < b ? -1 : a > b ? 1 : 0));
      assert.equal(new Set(ids.map(String)).size, ids.length);
    }
    assert.deepEqual(merged.winnersByLength["4"].winners, [whole.winnersByLength["4"].winners[0]]);
  } finally { await pool.close(); }
});
