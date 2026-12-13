import { performance } from "node:perf_hooks";
import createPrefixReplay from "../wasm/prefix-replay.js";
import { createPrefixReplayPool, mergePrefixReplayResults } from "./prefix-replay-pool.mjs";

const prefixId = 0x0deadbee;
const parentFree = 6;
const shardFree = 5;
const parentStarts = [0n, 0x210000000n, 0x870000000n, 0xfed000000n];
const parentJobs = parentStarts.map(suffixStart => ({ prefixId, suffixStart: suffixStart.toString(), freeSuffixNibbles: parentFree }));
const shardSize = 1n << BigInt(shardFree * 4);
const jobs = parentStarts.flatMap(suffixStart => Array.from({ length: 16 }, (_, index) => ({
  prefixId, suffixStart: (suffixStart + BigInt(index) * shardSize).toString(), freeSuffixNibbles: shardFree,
})));
const repeats = 3;

function u64(lo, hi) { return (BigInt(hi) << 32n) | BigInt(lo); }
function normalize(value) { return JSON.stringify(value); }

async function direct(wasm, job) {
  const start = BigInt(job.suffixStart);
  const handle = wasm._i4917_prefix_replay_create(job.prefixId,
    Number(start & 0xffffffffn), Number(start >> 32n), job.freeSuffixNibbles);
  if (!handle) throw new Error("direct WASM rejected aligned block");
  const summaryPtr = wasm._malloc(16 * 16 * 4);
  const copyPtr = wasm._malloc(4096 * 8);
  const began = performance.now();
  try {
    if (!wasm._i4917_prefix_replay_run(handle)) throw new Error("prefix replay failed");
    if (!wasm._i4917_prefix_replay_summary(handle, summaryPtr, 256)) throw new Error("summary failed");
    const words = new Uint32Array(wasm.HEAPU8.buffer, summaryPtr, 256);
    const buckets = [];
    const winnersByLength = {};
    for (let i = 0; i < 16; ++i) {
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
        for (let n = 0; n < copied; ++n) winners.push(u64(data[n * 2], data[n * 2 + 1]).toString());
      }
      winnersByLength[String(bucket.length)] = { bestScore: bucket.bestScore, winners };
    }
    return { result: { buckets, winnersByLength }, elapsedMs: performance.now() - began };
  } finally {
    wasm._free(copyPtr);
    wasm._free(summaryPtr);
    wasm._i4917_prefix_replay_destroy(handle);
  }
}

const moduleStart = performance.now();
const wasm = await createPrefixReplay();
const moduleInitializationMs = performance.now() - moduleStart;

const wholeResults = [];
const wholeMs = [];
const shardResults = [];
const shardMs = [];
for (let repeat = 0; repeat < repeats; repeat++) {
  let elapsed = 0;
  const each = [];
  for (const job of parentJobs) {
    const measured = await direct(wasm, job);
    elapsed += measured.elapsedMs;
    each.push(measured.result);
  }
  wholeResults.push(mergePrefixReplayResults(each));
  wholeMs.push(elapsed);

  elapsed = 0;
  const shardEach = [];
  for (const job of jobs) {
    const measured = await direct(wasm, job);
    elapsed += measured.elapsedMs;
    shardEach.push(measured.result);
  }
  shardResults.push(mergePrefixReplayResults(shardEach));
  shardMs.push(elapsed);
}
for (let i = 0; i < repeats; ++i) {
  if (normalize(wholeResults[i]) !== normalize(shardResults[i]))
    throw new Error(`direct whole-block/shard mismatch on repeat ${i}`);
}

const pooled = [];
for (const workerCount of [1, 2, 4, 5]) {
  const pool = await createPrefixReplayPool(workerCount);
  const samplesMs = [];
  let merged;
  try {
    for (let repeat = 0; repeat < repeats; repeat++) {
      const started = performance.now();
      merged = mergePrefixReplayResults(await pool.run(jobs));
      samplesMs.push(performance.now() - started);
      if (normalize(merged) !== normalize(shardResults[repeat]))
        throw new Error(`pool-${workerCount} mismatch on repeat ${repeat}`);
    }
    pooled.push({ workers: workerCount, initializationMs: pool.startupMs, warmSamplesMs: samplesMs });
  } finally { await pool.close(); }
}

console.log(JSON.stringify({
  schema: "4917-prefix-replay-node-pool-benchmark-v1",
  prefix: "deadbee",
  candidateCount: (BigInt(parentJobs.length) * (1n << BigInt(parentFree * 4))).toString(),
  parentBlocks: parentJobs.map(job => ({ suffixStart: job.suffixStart, freeSuffixNibbles: job.freeSuffixNibbles })),
  shardCount: jobs.length,
  shardFreeSuffixNibbles: shardFree,
  repeats,
  moduleInitializationMs,
  directWholeBlockMs: wholeMs,
  directSerialShardsMs: shardMs,
  pooledWorkers: pooled,
  correctness: "all direct whole-block, direct shard, and worker-pool results and tied winner IDs matched",
}, null, 2));
