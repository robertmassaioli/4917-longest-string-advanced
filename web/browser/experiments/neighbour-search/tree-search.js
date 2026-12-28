// Runs tree.wgsl on many blocks of 2^20 programs per submission.
export const BLOCK = 1n << 20n;
const HEAD_BYTES = 16, SUMMARY_WORDS = 26;

export async function createTreeSearch(device, code, { blocksPerGroup = 1, groups = 16, waves = 24, constants = {},
  forkCapacity = 65536 * blocksPerGroup, pendingCapacity = 1048576 * blocksPerGroup } = {}) {
  const U = GPUBufferUsage, module = device.createShaderModule({ code });
  const errors = (await module.getCompilationInfo()).messages.filter(m => m.type === "error");
  if (errors.length) throw new Error(`${errors[0].message} line ${errors[0].lineNum}`);
  const all = { FORK_CAPACITY: forkCapacity, PENDING_CAPACITY: pendingCapacity, ...constants };
  const make = (type, writable) => ({ visibility: GPUShaderStage.COMPUTE, buffer: { type: writable ? "storage" : type } });
  const queues = device.createBindGroupLayout({ entries: ["read-only-storage", "read-only-storage", 1, 1, 1, "read-only-storage", 1]
    .map((t, binding) => ({ binding, ...make(t, t === 1) })) });
  const control = device.createBindGroupLayout({ entries: ["uniform", 1, 1].map((t, binding) => ({ binding, ...make(t, t === 1) })) });
  // `info` is read by a wave and written between waves, so those two never share a layout.
  const between = device.createBindGroupLayout({ entries: [3, 4, 6].map(binding => ({ binding, ...make(0, true) })) });
  const pipeline = (entryPoint, layouts, constants) => device.createComputePipelineAsync({
    layout: device.createPipelineLayout({ bindGroupLayouts: layouts }), compute: { module, entryPoint, constants } });
  const [seed, prepare, wave] = await Promise.all([pipeline("seed", [between, control], all),
    pipeline("prepare", [between, control], all), pipeline("wave", [queues], all)]);
  const buffer = (size, usage) => device.createBuffer({ size, usage });
  const forks = [0, 1].map(() => buffer(forkCapacity * HEAD_BYTES, U.STORAGE));
  const pending = [0, 1].map(() => buffer(pendingCapacity * HEAD_BYTES, U.STORAGE));
  const queued = buffer(8, U.STORAGE), info = buffer(16, U.STORAGE), dispatch = buffer(12, U.STORAGE | U.INDIRECT);
  const blocks = buffer(256 * groups, U.UNIFORM | U.COPY_DST);
  const summary = buffer(256 * groups, U.STORAGE | U.COPY_SRC | U.COPY_DST);
  const read = buffer(256 * groups, U.MAP_READ | U.COPY_DST);
  const entry = (binding, b, offset, size) => ({ binding, resource: { buffer: b, offset, size } });
  const perGroup = Array.from({ length: groups }, (_, g) => ({
    control: device.createBindGroup({ layout: control, entries: [entry(0, blocks, g * 256, 16), entry(1, info), entry(2, dispatch)] }),
    between: device.createBindGroup({ layout: between, entries: [entry(3, pending[0]), entry(4, queued), entry(6, summary, g * 256, SUMMARY_WORDS * 4)] }),
    // Wave n reads side n % 2 and fills the other.
    waves: [0, 1].map(n => device.createBindGroup({ layout: queues, entries: [entry(0, forks[n]), entry(1, pending[n]),
      entry(2, forks[1 - n]), entry(3, pending[1 - n]), entry(4, queued), entry(5, info), entry(6, summary, g * 256, SUMMARY_WORDS * 4)] })),
  }));
  async function run(parts) {
    const count = parts.length, words = new Uint32Array(64 * count);
    parts.forEach(({ first, roots }, g) => words.set([Number(first & 0xffffffffn), Number(first >> 32n), roots, 0], g * 64));
    device.queue.writeBuffer(blocks, 0, words);
    const encoder = device.createCommandEncoder();
    encoder.clearBuffer(summary);
    const pass = encoder.beginComputePass();
    for (let g = 0; g < count; g++) {
      const group = perGroup[g];
      pass.setPipeline(seed); pass.setBindGroup(0, group.between); pass.setBindGroup(1, group.control);
      pass.dispatchWorkgroups(1);
      for (let n = 0; n <= waves; n++) {
        pass.setPipeline(prepare); pass.setBindGroup(0, group.between); pass.setBindGroup(1, group.control);
        pass.dispatchWorkgroups(1);
        if (n === waves) break;
        pass.setPipeline(wave); pass.setBindGroup(0, group.waves[n % 2]);
        pass.dispatchWorkgroupsIndirect(dispatch, 0);
      }
    }
    pass.end();
    encoder.copyBufferToBuffer(summary, 0, read, 0, 256 * count);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ, 0, 256 * count);
    const out = new Uint32Array(read.getMappedRange(0, 256 * count)).slice();
    read.unmap();
    return Array.from({ length: count }, (_, g) => ({ outcomes: Array.from(out.subarray(g * 64, g * 64 + 4)),
      best: Array.from(out.subarray(g * 64 + 4, g * 64 + 20)), left: out[g * 64 + 20], overflow: out[g * 64 + 21],
      waves: out[g * 64 + 22], items: out[g * 64 + 23], forks: out[g * 64 + 24], pending: out[g * 64 + 25] }));
  }
  // One block always fits the queues, so splitting an overflowing group always ends.
  async function exact(parts) {
    const began = performance.now(), found = await run(parts), ms = performance.now() - began;
    for (const group of found) group.ms = ms;
    for (const [g, { first, roots }] of parts.entries()) {
      const counted = found[g].outcomes.reduce((n, m) => n + m, 0);
      if (!found[g].overflow && !found[g].left && counted !== roots * 2 ** 20)
        throw new Error(`counted ${counted} of ${roots * 2 ** 20} programs at ${first}`);
      if (found[g].overflow) {
        if (roots === 1 || groups < 2) throw new Error(`the queues are too small at ${first}`);
        const half = roots >> 1;
        const [x, y] = await exact([{ first, roots: half }, { first: first + BigInt(half) * BLOCK, roots: roots - half }]);
        found[g] = { ...x, ms: Math.max(ms, x.ms, y.ms), splits: x.splits + y.splits + 1, items: x.items + y.items,
          outcomes: x.outcomes.map((n, k) => n + y.outcomes[k]), best: x.best.map((n, k) => Math.max(n, y.best[k])) };
      } else if (found[g].left) throw new Error(`${found[g].left} programs unfinished at ${first}`);
      else found[g].splits = 0;
    }
    return found;
  }
  /** Searches `count` groups of blocks from `start`, and returns each group's totals. */
  return (start, count = groups) => exact(Array.from({ length: count }, (_, g) =>
    ({ first: start + BigInt(g * blocksPerGroup) * BLOCK, roots: blocksPerGroup })));
}

/** The current shader, one batch per submission with its summaries read back, as the product runs it. */
export async function createFlatSearch(device, code, merge) {
  const U = GPUBufferUsage, COUNT = 1 << 20, TILES = COUNT / 256, module = device.createShaderModule({ code });
  const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "search" } });
  const params = device.createBuffer({ size: 32, usage: U.UNIFORM | U.COPY_DST });
  const results = device.createBuffer({ size: COUNT * 4, usage: U.STORAGE });
  const tiles = device.createBuffer({ size: TILES * 84, usage: U.STORAGE | U.COPY_SRC });
  const ids = device.createBuffer({ size: 8, usage: U.STORAGE });
  const read = device.createBuffer({ size: TILES * 84, usage: U.MAP_READ | U.COPY_DST });
  const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
    entries: [params, results, tiles, ids].map((buffer, binding) => ({ binding, resource: { buffer } })) });
  return async function search(start) {
    device.queue.writeBuffer(params, 0, new Uint32Array([Number(start & 0xffffffffn), Number(start >> 32n), COUNT, 16, 0, 0, 0, 0]));
    const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
    pass.setPipeline(pipeline); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(TILES); pass.end();
    encoder.copyBufferToBuffer(tiles, 0, read, 0, TILES * 84);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const { outcomes, bestByLength } = merge(new Uint32Array(read.getMappedRange()), TILES);
    read.unmap();
    return { outcomes: outcomes.slice(0, 4), best: Array.from(bestByLength), pending: outcomes[4] };
  };
}
