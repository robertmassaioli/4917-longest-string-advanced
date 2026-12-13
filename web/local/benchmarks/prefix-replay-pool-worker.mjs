import { parentPort, workerData } from "node:worker_threads";
import createPrefixReplay from "../wasm/prefix-replay.js";

const wasm = await createPrefixReplay();

function u64(lo, hi) { return (BigInt(hi) << 32n) | BigInt(lo); }

function run(job) {
  const handle = wasm._i4917_prefix_replay_create(
    job.prefixId, Number(BigInt(job.suffixStart) & 0xffffffffn),
    Number(BigInt(job.suffixStart) >> 32n), job.freeSuffixNibbles);
  if (!handle) throw new RangeError("WASM rejected aligned suffix block");
  const summaryPtr = wasm._malloc(16 * 16 * 4);
  try {
    if (!wasm._i4917_prefix_replay_run(handle)) throw new Error("prefix replay failed");
    if (!wasm._i4917_prefix_replay_summary(handle, summaryPtr, 16 * 16))
      throw new Error("prefix replay summary failed");
    const words = new Uint32Array(wasm.HEAPU8.buffer, summaryPtr, 16 * 16);
    const buckets = Array.from({ length: 16 }, (_, index) => {
      const at = index * 16;
      return {
        length: index + 1,
        halted: u64(words[at], words[at + 1]).toString(),
        cycled: u64(words[at + 2], words[at + 3]).toString(),
        pruned: u64(words[at + 4], words[at + 5]).toString(),
        errors: u64(words[at + 6], words[at + 7]).toString(),
        bestScore: u64(words[at + 8], words[at + 9]).toString(),
        winnerCount: u64(words[at + 10], words[at + 11]).toString(),
        firstWinner: u64(words[at + 12], words[at + 13]).toString(),
        totalIds: u64(words[at + 14], words[at + 15]).toString(),
      };
    });
    const copyCapacity = 4096;
    const copyPtr = wasm._malloc(copyCapacity * 8);
    try {
      const winnersByLength = {};
      for (const bucket of buckets) {
        const count = BigInt(bucket.winnerCount);
        if (!count) continue;
        if (count > BigInt(Number.MAX_SAFE_INTEGER))
          throw new RangeError("winner list is too large to transfer from worker");
        const ids = [];
        for (let offset = 0n; offset < count; offset += BigInt(copyCapacity)) {
          const copied = wasm._i4917_prefix_replay_copy_winners(
            handle, bucket.length, Number(offset & 0xffffffffn),
            Number(offset >> 32n), copyPtr, copyCapacity);
          const data = new Uint32Array(wasm.HEAPU8.buffer, copyPtr, copied * 2);
          for (let i = 0; i < copied; i++) ids.push(u64(data[i * 2], data[i * 2 + 1]).toString());
        }
        winnersByLength[String(bucket.length)] = {
          bestScore: bucket.bestScore,
          winners: ids,
        };
      }
      return { buckets, winnersByLength };
    } finally { wasm._free(copyPtr); }
  } finally {
    wasm._free(summaryPtr);
    wasm._i4917_prefix_replay_destroy(handle);
  }
}

parentPort.postMessage({ type: "ready", initializedAt: workerData.startedAt });
parentPort.on("message", ({ id, job }) => {
  try { parentPort.postMessage({ id, result: run(job) }); }
  catch (error) { parentPort.postMessage({ id, error: error?.stack ?? String(error) }); }
});
