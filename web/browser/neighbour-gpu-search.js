// Drives solver-search-neighbours.wgsl, which searches whole blocks of neighbouring
// programs as a tree. It returns totals only; the caller lists any winners.
import { mergeWideGpuBestScores, minimumWideGpuEffectiveLength, shouldRecordWideWinner } from "./wide-gpu-reduction.js";

export const NEIGHBOUR_BLOCK_SIZE = 1 << 20;
const BLOCK = BigInt(NEIGHBOUR_BLOCK_SIZE);
const GROUPS_PER_JOB = 2;
// Step limits grow fourfold each wave, so this many outlast any program seen.
const WAVES = 24;
// A waiting program keeps its score in 14 bits, so this score or more may be too low.
const SCORE_LIMIT = 0x3fff;
const ITEM_BYTES = 16, SLOT_BYTES = 256, SLOT_WORDS = SLOT_BYTES / 4, SUMMARY_BYTES = 26 * 4;

// Queues for 16 blocks at once take 128 MB. The small ones take 34 MB, and one block can
// never overflow them.
export const NEIGHBOUR_QUEUE_SIZES = [
  { groupBlocks: 16, forks: 1 << 20, pending: 3 << 20 },
  { groupBlocks: 1, forks: 1 << 16, pending: 1 << 20 },
];

/** The part of a range made of whole blocks, or null when there is none. */
export function wholeNeighbourBlocks(start, end) {
  const from = (start + BLOCK - 1n) / BLOCK * BLOCK, to = end / BLOCK * BLOCK;
  return from < to ? { from, to } : null;
}

/** Cut the next job into groups that share the queues, in ID order. */
export function neighbourJobGroups(from, to, jobBlocks, groupBlocks) {
  const groups = [];
  let left = Math.min(jobBlocks, groupBlocks * GROUPS_PER_JOB, Number((to - from) / BLOCK));
  for (let first = from; left > 0;) {
    const blocks = Math.min(left, groupBlocks);
    groups.push({ first, blocks });
    first += BigInt(blocks) * BLOCK;
    left -= blocks;
  }
  return groups;
}

/** Pick the next job's size, so a GPU of any speed gets jobs of up to about `targetMs`. */
export function nextNeighbourJobBlocks(blocks, elapsedMs, maxBlocks, targetMs = 100) {
  if (elapsedMs > targetMs) return Math.max(1, Math.floor(blocks * targetMs / elapsedMs));
  return elapsedMs < targetMs / 2 ? Math.min(maxBlocks, blocks * 2) : Math.min(maxBlocks, blocks);
}

/**
 * Remembers which groups hold the best score for each program length. A better score
 * drops the groups before it, so only those with a final winner are ever run one by one.
 */
export function createWinnerGroups(winnersByLength = {}) {
  const best = Array.from({ length: 16 }, (_, index) => {
    const score = winnersByLength[String(index + 1)]?.bestScore;
    return { score: score === null || score === undefined ? -1 : Number(score), groups: [] };
  });
  return {
    note({ first, blocks, bestByLength }) {
      const shortest = minimumWideGpuEffectiveLength(first, first + BigInt(blocks) * BLOCK);
      for (let length = shortest; length <= 16; length++) {
        const score = bestByLength[length - 1], mine = best[length - 1];
        if (!shouldRecordWideWinner(score, length) || score < mine.score) continue;
        if (score > mine.score) { mine.score = score; mine.groups = []; }
        mine.groups.push({ first, blocks });
      }
    },
    /** The groups to list, in ID order. Groups are noted in ID order. */
    groups: () => [...new Map(best.flatMap(({ groups }) => groups).map(group => [group.first, group])).values()]
      .sort((a, b) => a.first < b.first ? -1 : 1),
    /** Throws unless every score the search counted was found again and listed. */
    checkListed(listedByLength) {
      for (const [index, { score, groups }] of best.entries()) {
        const bucket = listedByLength[String(index + 1)];
        if (groups.length > 0 && (bucket?.bestScore !== BigInt(score) || !bucket.winners.length))
          throw new Error(`WebGPU counted a best score of ${score} at length ${index + 1} but could not list its program`);
      }
    },
    /** Whether a batch holds a program with a final best score. */
    hasWinner: bestByLength => best.some(({ score, groups }, index) => groups.length > 0 && bestByLength[index] === score),
  };
}

/** Create the search with the largest queues the device has memory for. */
export async function createNeighbourSearch(device, code, { waitForReadback = promise => promise,
  queueSizes = NEIGHBOUR_QUEUE_SIZES, scoreLimit = SCORE_LIMIT } = {}) {
  const module = device.createShaderModule({ code });
  const errors = (await module.getCompilationInfo()).messages.filter(message => message.type === "error");
  if (errors.length) throw new Error(`WGSL compilation failed: ${errors.map(error => error.message).join("; ")}`);
  let reason;
  for (const size of queueSizes) {
    // Running out of memory does not throw; it is only reported to an error scope.
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    let search, failure;
    try { search = await build(device, module, size, waitForReadback, scoreLimit); }
    catch (error) { failure = error; }
    const problems = [await device.popErrorScope(), await device.popErrorScope()];
    failure ??= problems.find(Boolean);
    if (!failure) return search;
    search?.destroy();
    reason = failure.message;
  }
  throw new Error(`could not set up the neighbour search: ${reason}`);
}

async function build(device, module, { groupBlocks, forks: forkCapacity, pending: pendingCapacity }, waitForReadback, scoreLimit) {
  const usage = GPUBufferUsage, buffers = [];
  const buffer = (size, flags) => { const made = device.createBuffer({ size, usage: flags }); buffers.push(made); return made; };
  const destroy = () => { for (const made of buffers) made.destroy(); };
  try {
    const layout = types => device.createBindGroupLayout({ entries: types.map(([binding, type]) =>
      ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } })) });
    const read = "read-only-storage", write = "storage";
    const waveLayout = layout([[0, read], [1, read], [2, write], [3, write], [4, write], [5, read], [6, write]]);
    // `info` is read by a wave and written between waves, so those never share a layout.
    const betweenLayout = layout([[3, write], [4, write], [6, write]]);
    const controlLayout = layout([[0, "uniform"], [1, write], [2, write]]);
    const pipeline = (entryPoint, bindGroupLayouts) => device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts }),
      compute: { module, entryPoint, constants: { FORK_CAPACITY: forkCapacity, PENDING_CAPACITY: pendingCapacity } } });
    const [seed, prepare, wave] = await Promise.all([pipeline("seed", [betweenLayout, controlLayout]),
      pipeline("prepare", [betweenLayout, controlLayout]), pipeline("wave", [waveLayout])]);

    const forks = [0, 1].map(() => buffer(forkCapacity * ITEM_BYTES, usage.STORAGE));
    const pending = [0, 1].map(() => buffer(pendingCapacity * ITEM_BYTES, usage.STORAGE));
    const queued = buffer(8, usage.STORAGE), info = buffer(16, usage.STORAGE);
    const dispatch = buffer(12, usage.STORAGE | usage.INDIRECT);
    const blocks = buffer(SLOT_BYTES * GROUPS_PER_JOB, usage.UNIFORM | usage.COPY_DST);
    const summary = buffer(SLOT_BYTES * GROUPS_PER_JOB, usage.STORAGE | usage.COPY_SRC | usage.COPY_DST);
    const readback = buffer(SLOT_BYTES * GROUPS_PER_JOB, usage.MAP_READ | usage.COPY_DST);
    const bind = (bindLayout, entries) => device.createBindGroup({ layout: bindLayout, entries:
      entries.map(([binding, made, offset, size]) => ({ binding, resource: { buffer: made, offset, size } })) });
    const slots = Array.from({ length: GROUPS_PER_JOB }, (_, slot) => {
      const totals = [6, summary, slot * SLOT_BYTES, SUMMARY_BYTES];
      return {
        control: bind(controlLayout, [[0, blocks, slot * SLOT_BYTES, 16], [1, info], [2, dispatch]]),
        between: bind(betweenLayout, [[3, pending[0]], [4, queued], totals]),
        // Wave n reads side n % 2 and fills the other.
        waves: [0, 1].map(n => bind(waveLayout, [[0, forks[n]], [1, pending[n]], [2, forks[1 - n]],
          [3, pending[1 - n]], [4, queued], [5, info], totals])),
      };
    });

    const run = async groups => {
      const words = new Uint32Array(SLOT_WORDS * groups.length), bytes = SLOT_BYTES * groups.length;
      groups.forEach((group, slot) => words.set([Number(group.first & 0xffff_ffffn), Number(group.first >> 32n),
        group.blocks], slot * SLOT_WORDS));
      device.queue.writeBuffer(blocks, 0, words);
      const encoder = device.createCommandEncoder();
      encoder.clearBuffer(summary);
      const pass = encoder.beginComputePass();
      const single = (made, slot) => {
        pass.setPipeline(made);
        pass.setBindGroup(0, slot.between);
        pass.setBindGroup(1, slot.control);
        pass.dispatchWorkgroups(1);
      };
      for (const slot of slots.slice(0, groups.length)) {
        single(seed, slot);
        single(prepare, slot);
        for (let n = 0; n < WAVES; n++) {
          pass.setPipeline(wave);
          pass.setBindGroup(0, slot.waves[n % 2]);
          pass.dispatchWorkgroupsIndirect(dispatch, 0);
          single(prepare, slot);
        }
      }
      pass.end();
      encoder.copyBufferToBuffer(summary, 0, readback, 0, bytes);
      device.queue.submit([encoder.finish()]);
      if (await waitForReadback(readback.mapAsync(GPUMapMode.READ, 0, bytes).then(() => true)) === false) return null;
      const out = new Uint32Array(readback.getMappedRange(0, bytes)).slice();
      readback.unmap();
      return groups.map((group, slot) => {
        const at = slot * SLOT_WORDS;
        return { ...group, outcomes: Array.from(out.subarray(at, at + 4)), bestByLength: out.slice(at + 4, at + 20),
          unfinished: out[at + 20], overflowed: out[at + 21] !== 0, items: out[at + 23], splits: 0 };
      });
    };

    /**
     * Search up to two groups of blocks. Returns { groups } with each group's outcome
     * counts (pruned, halted, looping, errors) and best score per length, or { stop }.
     */
    const search = async (groups, stopCheck = () => null) => {
      const stop = stopCheck();
      if (stop) return { stop };
      const found = await run(groups);
      if (!found) return { stop: "cancelled" };
      for (const [index, group] of found.entries()) {
        const { first, blocks: size } = group;
        if (group.overflowed) {
          if (size === 1) throw new Error(`the neighbour search queues are too small at ${first}`);
          const half = size >> 1;
          const parts = await search([{ first, blocks: half },
            { first: first + BigInt(half) * BLOCK, blocks: size - half }], stopCheck);
          if (parts.stop) return parts;
          const [low, high] = parts.groups;
          found[index] = { first, blocks: size, outcomes: low.outcomes.map((count, k) => count + high.outcomes[k]),
            bestByLength: mergeWideGpuBestScores(low.bestByLength, high.bestByLength),
            items: low.items + high.items, splits: 1 + low.splits + high.splits };
          continue;
        }
        const counted = group.outcomes.reduce((sum, count) => sum + count, 0);
        if (group.unfinished !== 0 || counted !== size * NEIGHBOUR_BLOCK_SIZE)
          throw new Error(`the neighbour search counted ${counted} of ${size * NEIGHBOUR_BLOCK_SIZE} programs at ${first}`);
        if (group.bestByLength.some(score => score >= scoreLimit))
          throw new Error(`a score at ${first} is too high for the neighbour search to count`);
      }
      return { groups: found };
    };
    return { groupBlocks, maxJobBlocks: groupBlocks * GROUPS_PER_JOB, search, destroy };
  } catch (error) {
    destroy();
    throw error;
  }
}
