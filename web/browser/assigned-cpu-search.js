// Searches one assigned range on the CPU with the C++ range search in the WASM
// module. The module is passed in, so tests can use the Node build of it.

const SUFFIX_BITS = 36n;
const SUFFIX_SIZE = 1n << SUFFIX_BITS;
// The search shares work between neighbouring programs, so bigger steps are faster.
// A step cannot be interrupted: most take a few milliseconds, but the slowest seen
// took about 70 ms on a fast computer, so much bigger ones would delay cancelling.
export const STEP_CANDIDATES = 65536;
// How long to search before letting the worker handle messages such as cancel.
export const CPU_SLICE_MS = { low: 25, balanced: 50, high: 100 };
export const CPU_PROGRESS_INTERVAL_MS = 200;

const words = value => [Number(value & 0xffff_ffffn), Number(value >> 32n)];
const u64 = (low, high) => (BigInt(high) << 32n) | BigInt(low);

/** Split an assigned interval into the prefix and suffix range the search takes. */
export function assignedCpuRange(assignment) {
  if (assignment.length !== 16) throw new RangeError("assigned CPU search requires length 16");
  const start = BigInt(assignment.interval.startId);
  const end = BigInt(assignment.interval.endId);
  if (start < 0n || end <= start || end > (1n << 64n)) throw new RangeError("invalid assigned interval");
  const prefix = start >> SUFFIX_BITS;
  if ((end - 1n) >> SUFFIX_BITS !== prefix)
    throw new RangeError("assigned interval crosses its seven-nibble prefix range");
  return { prefix: Number(prefix), suffixStart: start % SUFFIX_SIZE, suffixCount: end - start };
}

function readWinners(Module, search, output) {
  const winnersByLength = Object.create(null);
  for (let length = 1; length <= 16; length++) {
    const pointer = Module._i4917_range_winners(search, length, output);
    // Look the memory up each time: it moves whenever the module grows.
    const [bestLow, bestHigh, count, tiedLow, tiedHigh] = new Uint32Array(Module.HEAPU8.buffer, output, 5);
    if (count === 0) continue;
    winnersByLength[length] = { bestScore: u64(bestLow, bestHigh), tiedPrograms: u64(tiedLow, tiedHigh),
      winners: Array.from(new BigUint64Array(Module.HEAPU8.buffer, pointer, count), id => ({ id: id.toString() })) };
  }
  return winnersByLength;
}

/**
 * Returns `{ stopped }` when `stopCheck` gives a reason to stop, otherwise the
 * outcome counts and the winners. A stopped search returns no partial result.
 */
export async function searchAssignedRange(Module, assignment, { stopCheck, intensity, onProgress,
  now = () => performance.now(), yieldToWorker = () => new Promise(resolve => setTimeout(resolve, 0)) }) {
  const { prefix, suffixStart, suffixCount } = assignedCpuRange(assignment);
  const sliceMs = CPU_SLICE_MS[intensity] ?? CPU_SLICE_MS.balanced;
  const search = Module._i4917_range_create(prefix, ...words(suffixStart), ...words(suffixCount));
  if (!search) throw new Error("The CPU search rejected the assigned range");
  const output = Module._malloc(40);
  try {
    let lastProgressAt = now();
    for (;;) {
      const stopped = stopCheck();
      if (stopped) return { stopped };
      const sliceEnd = now() + sliceMs;
      let complete;
      do complete = Boolean(Module._i4917_range_advance(search, STEP_CANDIDATES));
      while (!complete && now() < sliceEnd);
      Module._i4917_range_progress(search, output);
      const values = new Uint32Array(Module.HEAPU8.buffer, output, 10);
      const [completed, halted, cycled, pruned, errors] =
        [0, 2, 4, 6, 8].map(index => u64(values[index], values[index + 1]));
      if (complete || now() - lastProgressAt >= CPU_PROGRESS_INTERVAL_MS) {
        onProgress(completed, suffixCount);
        lastProgressAt = now();
      }
      if (complete) {
        if (completed !== suffixCount || halted + cycled + pruned + errors !== suffixCount)
          throw new Error(`The CPU search counted ${halted + cycled + pruned + errors} of ${suffixCount} candidates`);
        return { halted, cycled, pruned, errors, winnersByLength: readWinners(Module, search, output) };
      }
      await yieldToWorker();
    }
  } finally {
    Module._free(output);
    Module._i4917_range_destroy(search);
  }
}
