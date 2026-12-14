import createPrefixReplay from "./wasm/prefix-replay.js";
import { combineU64Words, prefixReplaySummaryToPartial, splitU64Words } from "./prefix-replay-pool.js";
import { mergeUnitResults } from "./cpu-worker-pool.js";

let modulePromise;
function wasm() { modulePromise ??= createPrefixReplay(); return modulePromise; }

function u64Arg(value) { return splitU64Words(value); }

function runBlock(Module, block) {
  const suffixStart = BigInt(block.suffixStart);
  const [suffixLo, suffixHi] = u64Arg(suffixStart);
  const handle = Module._i4917_prefix_replay_create(Number(block.prefixId), suffixLo, suffixHi,
    block.freeSuffixNibbles);
  if (!handle) throw new Error("prefix replay WASM rejected the aligned suffix block");
  const summaryPtr = Module._malloc(16 * 16 * Uint32Array.BYTES_PER_ELEMENT);
  if (!summaryPtr) { Module._i4917_prefix_replay_destroy(handle); throw new Error("prefix replay WASM could not allocate its summary"); }
  try {
    const started = performance.now();
    if (!Module._i4917_prefix_replay_run(handle)) throw new Error("prefix replay WASM search failed");
    const elapsedMs = performance.now() - started;
    if (!Module._i4917_prefix_replay_summary(handle, summaryPtr, 16 * 16))
      throw new Error("prefix replay WASM summary failed");
    const summary = new Uint32Array(Module.HEAPU8.buffer, summaryPtr, 16 * 16).slice();
    return { summary, elapsedMs, handle };
  } catch (error) {
    Module._i4917_prefix_replay_destroy(handle);
    throw error;
  } finally { Module._free(summaryPtr); }
}

function readWinners(Module, handle, summary) {
  const byLength = Object.create(null);
  const capacity = 8192;
  const outputPtr = Module._malloc(capacity * 2 * Uint32Array.BYTES_PER_ELEMENT);
  if (!outputPtr) throw new Error("prefix replay WASM could not allocate a winner copy buffer");
  try {
    for (let index = 0; index < 16; index++) {
      const count = combineU64Words(summary[index * 16 + 10], summary[index * 16 + 11]);
      if (count === 0n) continue;
      const ids = [];
      for (let offset = 0n; offset < count;) {
        const [offsetLo, offsetHi] = u64Arg(offset);
        const copied = Module._i4917_prefix_replay_copy_winners(handle, index + 1, offsetLo, offsetHi,
          outputPtr, capacity);
        if (!copied) throw new Error("prefix replay WASM returned a truncated winner list");
        const pairs = new Uint32Array(Module.HEAPU8.buffer, outputPtr, copied * 2);
        for (let row = 0; row < copied; row++) ids.push(combineU64Words(pairs[row * 2], pairs[row * 2 + 1]).toString());
        offset += BigInt(copied);
      }
      if (BigInt(ids.length) !== count) throw new Error("prefix replay winner copy did not return every tied winner");
      byLength[String(index + 1)] = ids;
    }
    return byLength;
  } finally { Module._free(outputPtr); }
}

self.onmessage = async ({ data }) => {
  if (data.type !== "prefix-block" && data.type !== "prefix-block-batch" && data.type !== "prefix-calibration-block") return;
  let Module;
  try {
    Module = await wasm();
    if (data.type === "prefix-block-batch") {
      const partials = [];
      let elapsedMs = 0;
      for (const block of data.blocks) {
        const { summary, elapsedMs: blockElapsed, handle } = runBlock(Module, block);
        elapsedMs += blockElapsed;
        try { partials.push(prefixReplaySummaryToPartial(data.assignment, block.interval, summary, readWinners(Module, handle, summary))); }
        finally { Module._i4917_prefix_replay_destroy(handle); }
      }
      const first = data.blocks[0].interval.startId;
      const last = data.blocks.at(-1).interval.endId;
      const batchAssignment = { ...data.assignment, interval: { startId: first, endId: last } };
      const partial = { chunkInterval: batchAssignment.interval, result: mergeUnitResults(batchAssignment, partials) };
      self.postMessage({ taskId: data.taskId, partial, elapsedMs });
    } else {
      const { summary, elapsedMs, handle } = runBlock(Module, data.block);
      try {
        if (data.type === "prefix-calibration-block") {
        const candidateCount = 1n << BigInt(4 * data.block.freeSuffixNibbles);
        self.postMessage({ taskId: data.taskId, candidateCount: candidateCount.toString(), elapsedMs });
        } else {
          const winners = readWinners(Module, handle, summary);
          const partial = prefixReplaySummaryToPartial(data.assignment, data.block.interval, summary, winners);
          self.postMessage({ taskId: data.taskId, partial, elapsedMs });
        }
      } finally { Module._i4917_prefix_replay_destroy(handle); }
    }
  } catch (error) {
    self.postMessage({ taskId: data.taskId, error: error?.stack || String(error) });
  }
};
