import { performance } from "node:perf_hooks";
import createMachine from "../../local/wasm/machine.js";
import createPrefixReplay from "../../local/wasm/prefix-replay.js";
import { decodeProgramId } from "../candidate-range.js";
import { shouldRecordWideWinner } from "../wide-gpu-reduction.js";

const prefix = (process.argv.find(value => value.startsWith("--prefix="))?.split("=", 2)[1] ?? "deadbee")
  .toLowerCase();
const freeValue = Number(process.argv.find(value => value.startsWith("--free-suffix-nibbles="))?.split("=", 2)[1] ?? "4");
const startsText = process.argv.find(value => value.startsWith("--suffix-starts="))?.split("=", 2)[1]
  ?? "0x0,0x12340000,0xa1b2c0000";
const suffixStarts = startsText.split(",").map(value => BigInt(value));
if (!/^[0-9a-f]{7}$/.test(prefix)) throw new RangeError("--prefix must be seven hex nibbles");
if (!Number.isInteger(freeValue) || freeValue < 0 || freeValue > 9)
  throw new RangeError("--free-suffix-nibbles must be from 0 through 9");

const prefixId = Number(BigInt(`0x${prefix}`));
const blockSize = 1n << BigInt(4 * freeValue);
const suffixDomain = 1n << 36n;
for (const start of suffixStarts) {
  if (start < 0n || start % blockSize !== 0n || start + blockSize > suffixDomain)
    throw new RangeError(`suffix block ${start} must be aligned and inside the 36-bit prefix range`);
}

const machine = await createMachine();
const prefixModule = await createPrefixReplay();

function u64(lo, hi) { return (BigInt(hi) << 32n) | BigInt(lo); }
function elapsedMs(started) { return Number(process.hrtime.bigint() - started) / 1e6; }

function readNewSummary(summaryPtr) {
  const words = new Uint32Array(prefixModule.HEAPU8.buffer, summaryPtr, 16 * 16);
  const output = Array.from({ length: 16 }, (_, bucketIndex) => {
    const length = bucketIndex + 1;
    const at = bucketIndex * 16;
    return {
      length,
      halted: u64(words[at], words[at + 1]),
      cycled: u64(words[at + 2], words[at + 3]),
      pruned: u64(words[at + 4], words[at + 5]),
      errors: u64(words[at + 6], words[at + 7]),
      bestScore: u64(words[at + 8], words[at + 9]),
      winnerCount: u64(words[at + 10], words[at + 11]),
      firstWinner: u64(words[at + 12], words[at + 13]),
      totalIds: u64(words[at + 14], words[at + 15]),
    };
  });
  return output;
}

function readNewWinners(handle, summary) {
  const copyCapacity = 4096;
  const copyPtr = prefixModule._malloc(copyCapacity * 8);
  try {
    const result = {};
    for (const bucket of summary) {
      if (bucket.winnerCount === 0n) continue;
      if (bucket.winnerCount > 1_000_000n)
        throw new RangeError(`winner list for length ${bucket.length} is too large for this benchmark`);
      const ids = [];
      for (let offset = 0n; offset < bucket.winnerCount; offset += BigInt(copyCapacity)) {
        const copied = prefixModule._i4917_prefix_replay_copy_winners(
          handle, bucket.length,
          Number(offset & 0xffffffffn), Number(offset >> 32n), copyPtr, copyCapacity);
        const words = new Uint32Array(prefixModule.HEAPU8.buffer, copyPtr, copied * 2);
        for (let i = 0; i < copied; ++i) ids.push(u64(words[i * 2], words[i * 2 + 1]).toString());
      }
      result[String(bucket.length)] = {
        bestScore: bucket.bestScore.toString(),
        winners: ids.map(id => ({ id })),
      };
    }
    return result;
  } finally { prefixModule._free(copyPtr); }
}

function runPrefixReplay(suffixStart) {
  const started = process.hrtime.bigint();
  const handle = prefixModule._i4917_prefix_replay_create(
    prefixId,
    Number(suffixStart & 0xffffffffn),
    Number(suffixStart >> 32n),
    freeValue);
  if (!handle) throw new Error("prefix replay WASM rejected the aligned block");
  const summaryPtr = prefixModule._malloc(16 * 16 * 4);
  try {
    if (!prefixModule._i4917_prefix_replay_run(handle))
      throw new Error("prefix replay WASM search failed");
    if (!prefixModule._i4917_prefix_replay_summary(handle, summaryPtr, 16 * 16))
      throw new Error("prefix replay WASM summary failed");
    const summary = readNewSummary(summaryPtr);
    const winnersByLength = readNewWinners(handle, summary);
    return { elapsedMs: elapsedMs(started), summary, winnersByLength };
  } finally {
    prefixModule._free(summaryPtr);
    prefixModule._i4917_prefix_replay_destroy(handle);
  }
}

function runCurrentWasm(suffixStart) {
  const rangeStart = (BigInt(`0x${prefix}`) << 36n) | suffixStart;
  const count = Number(blockSize);
  const totals = { halted: 0n, cycled: 0n, pruned: 0n, errors: 0n, winnersByLength: {} };
  const outPtr = machine._malloc(24);
  const started = process.hrtime.bigint();
  try {
    for (let offset = 0; offset < count; ++offset) {
      const id = rangeStart + BigInt(offset);
      const program16 = decodeProgramId(id.toString(), 16);
      let effectiveLength = 16;
      let effectiveId = id;
      while (effectiveLength > 1 && effectiveId % 16n === 0n) {
        effectiveLength--;
        effectiveId >>= 4n;
      }
      const program = program16.slice(0, effectiveLength);
      if (!program.some(op => op === 8 || op === 11 || op === 12)) {
        totals.pruned++;
        continue;
      }

      const programPtr = machine._malloc(program.length);
      machine.HEAPU8.set(program, programPtr);
      const evaluation = machine._i4917_resume_create(programPtr, program.length);
      machine._free(programPtr);
      if (!evaluation) throw new Error(`existing WASM rejected candidate ${id}`);
      let status = 2;
      try {
        while (status === 2) {
          machine._i4917_resume_advance_flat(evaluation, 50_000, outPtr);
          status = new Uint32Array(machine.HEAPU8.buffer, outPtr, 6)[0];
        }
        const values = new Uint32Array(machine.HEAPU8.buffer, outPtr, 6);
        const score = u64(values[3], values[4]);
        if (status === 0) {
          totals.halted++;
          if (shouldRecordWideWinner(score, effectiveLength)) {
            const key = String(effectiveLength);
            const bucket = totals.winnersByLength[key] ??= { bestScore: null, winners: [] };
            if (bucket.bestScore === null || score > bucket.bestScore) {
              bucket.bestScore = score;
              bucket.winners = [{ id: id.toString() }];
            } else if (score === bucket.bestScore) {
              bucket.winners.push({ id: id.toString() });
            }
          }
        } else if (status === 1) totals.cycled++;
        else totals.errors++;
      } finally { machine._i4917_resume_destroy(evaluation); }
    }
  } finally { machine._free(outPtr); }
  return {
    elapsedMs: elapsedMs(started),
    summary: {
      halted: totals.halted,
      cycled: totals.cycled,
      pruned: totals.pruned,
      errors: totals.errors,
      totalIds: totals.halted + totals.cycled + totals.pruned + totals.errors,
    },
    winnersByLength: totals.winnersByLength,
  };
}

function comparableNew(result) {
  const aggregate = { halted: 0n, cycled: 0n, pruned: 0n, errors: 0n, totalIds: 0n };
  const winnersByLength = {};
  for (const bucket of result.summary) {
    aggregate.halted += bucket.halted;
    aggregate.cycled += bucket.cycled;
    aggregate.pruned += bucket.pruned;
    aggregate.errors += bucket.errors;
    aggregate.totalIds += bucket.totalIds;
    if (bucket.winnerCount > 0n)
      winnersByLength[String(bucket.length)] = result.winnersByLength[String(bucket.length)];
  }
  return { summary: aggregate, winnersByLength };
}

function normalize(value) {
  return JSON.stringify(value, (_key, item) => typeof item === "bigint" ? item.toString() : item);
}

const runs = [];
for (const suffixStart of suffixStarts) {
  const prefixReplay = runPrefixReplay(suffixStart);
  const current = runCurrentWasm(suffixStart);
  const prefixComparable = comparableNew(prefixReplay);
  const currentComparable = { summary: current.summary, winnersByLength: current.winnersByLength };
  const parity = normalize(prefixComparable) === normalize(currentComparable);
  if (!parity) {
    throw new Error(`WASM parity mismatch at suffix ${suffixStart}: ${normalize({ prefixComparable, current: currentComparable })}`);
  }
  runs.push({
    suffixStart: suffixStart.toString(),
    suffixEnd: (suffixStart + blockSize).toString(),
    candidateCount: blockSize.toString(),
    prefixReplayMs: prefixReplay.elapsedMs,
    currentPerIdWasmMs: current.elapsedMs,
    speedup: current.elapsedMs / prefixReplay.elapsedMs,
    parity,
    outcomes: Object.fromEntries(Object.entries(current.summary).map(([key, value]) => [key, value.toString()])),
    winnersByLength: current.winnersByLength,
  });
}

console.log(JSON.stringify({
  schema: "4917-prefix-replay-wasm-benchmark-v1",
  prefix,
  freeSuffixNibbles: freeValue,
  blockCandidates: blockSize.toString(),
  wasmModuleInitializationIncluded: false,
  result: "all sampled intervals matched outcomes and winner IDs",
  runs,
}, (_key, item) => typeof item === "bigint" ? item.toString() : item, 2));
