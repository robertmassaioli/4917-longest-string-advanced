import createMachine from "./wasm/machine.js";
import { MAX_LISTED_WINNERS, decodeProgramId, splitU64, winnerSummary } from "./candidate-range.js";
import { evaluateAssignedUnitBackend } from "./assigned-unit-backend.js";
import { searchAssignedRange } from "./assigned-cpu-search.js";
import { WIDE_GPU_MAX_BATCH_SIZE, mergeWideGpuTileSummaries, wideGpuBatchLayout,
  splitWideGpuCompactedRows, encodeWideGpuCandidateIds, combineWideGpuPasses,
  shouldRecordWideWinner, canSkipWideGpuCompaction, minimumWideGpuEffectiveLength,
  mergeWideGpuBestScores } from "./wide-gpu-reduction.js";
import { NEIGHBOUR_BLOCK_SIZE, createNeighbourSearch, createWinnerGroups, neighbourJobGroups, nextNeighbourJobBlocks,
  wholeNeighbourBlocks } from "./neighbour-gpu-search.js";

let machinePromise;
let cancelled = false;
let tracePerformanceEnabled = false;
let traceMeasureSequence = 0;
const cancelWaiters = new Set();

function traceStart(label) {
  if (!tracePerformanceEnabled) return null;
  const name = `4917 ${label} ${++traceMeasureSequence}`;
  performance.mark(`${name}:start`);
  return name;
}

function traceEnd(name) {
  if (!name) return;
  performance.mark(`${name}:end`);
  performance.measure(name, `${name}:start`, `${name}:end`);
}

async function machine() {
  machinePromise ??= createMachine();
  return machinePromise;
}

function runCpu(idText, length, budget) {
  return machine().then((Module) => new Promise((resolve, reject) => {
    const program = decodeProgramId(idText, length);
    const programPtr = Module._malloc(program.length);
    Module.HEAPU8.set(program, programPtr);
    const handle = Module._i4917_resume_create(programPtr, length);
    Module._free(programPtr);
    if (!handle) { reject(new Error("WASM evaluator rejected the candidate")); return; }
    const outPtr = Module._malloc(24);
    let accumulated = 0n;
    const slice = () => {
      if (cancelled) { Module._i4917_resume_destroy(handle); Module._free(outPtr); resolve({ cancelled: true }); return; }
      const perSlice = Math.max(1, Math.min(250000, budget));
      Module._i4917_resume_advance_flat(handle, perSlice, outPtr);
      const values = new Uint32Array(Module.HEAPU8.buffer, outPtr, 6);
      const status = values[0];
      const steps = (BigInt(values[2]) << 32n) | BigInt(values[1]);
      const score = (BigInt(values[4]) << 32n) | BigInt(values[3]);
      accumulated = steps;
      if (status === 2) {
        self.postMessage({ type: "progress", steps: accumulated.toString() });
        setTimeout(slice, 0);
        return;
      }
      Module._i4917_resume_destroy(handle);
      Module._free(outPtr);
      resolve({ status, steps: steps.toString(), outputCharacters: score.toString() });
    };
    slice();
  }));
}

function makeUnitStopCheck(remainingMs, deadlineEpochMs) {
  const monotonicDeadline = Number.isFinite(remainingMs) ? performance.now() + Math.max(0, remainingMs) : Infinity;
  return () => cancelled ? "cancelled" :
    (performance.now() >= monotonicDeadline || (Number.isFinite(deadlineEpochMs) && Date.now() >= deadlineEpochMs)
      ? "expired" : null);
}

function createUnitTotals() {
  return { halted: 0n, cycled: 0n, pruned: 0n, errors: 0n, winnersByLength: Object.create(null) };
}

function effectiveLengthForId(id, declaredLength) {
  let length = declaredLength;
  while (length > 1 && id % 16n === 0n) { length -= 1; id >>= 4n; }
  return length;
}

// GPU tile summaries account for all terminal outcomes in bulk. Compacted
// GPU winners only need to populate winner buckets; incrementing `halted`
// again here would count every retained winner twice.
function recordUnitWinner(totals, id, declaredLength, score) {
  const effectiveLength = effectiveLengthForId(id, declaredLength);
  if (!shouldRecordWideWinner(Number(score), effectiveLength)) return;
  const key = String(effectiveLength);
  const bucket = totals.winnersByLength[key] ??= { bestScore: null, winners: [], tiedPrograms: 0n };
  if (bucket.bestScore === null || score > bucket.bestScore) {
    bucket.bestScore = score;
    bucket.winners = [];
    bucket.tiedPrograms = 0n;
  } else if (score < bucket.bestScore) return;
  bucket.tiedPrograms++;
  if (bucket.winners.length < MAX_LISTED_WINNERS) bucket.winners.push({ id: id.toString() });
}

async function makeUnitResponse(assignment, totals, backendUsed, fallbackReason = null) {
  const winnersByLength = Object.fromEntries(Object.keys(totals.winnersByLength)
    .sort((a, b) => Number(a) - Number(b))
    .map(key => [key, winnerSummary(totals.winnersByLength[key])]));
  const result = {
    protocolVersion: assignment.protocolVersion, kind: "unit-result",
    jobId: assignment.jobId, campaignId: assignment.campaignId,
    leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator,
    outcomes: { halted: totals.halted.toString(), cycled: totals.cycled.toString(), pruned: totals.pruned.toString(), errors: totals.errors.toString() },
    winnersByLength,
  };
  return { result, chunkInterval: assignment.interval, backendUsed, fallbackReason };
}

async function solveAssignedUnitCpu(assignment, stopCheck, intensity) {
  const totals = await searchAssignedRange(await machine(), assignment, { stopCheck, intensity,
    onProgress: (completed, total) => self.postMessage({ type: "solve-progress",
      completed: completed.toString(), total: total.toString() }) });
  return totals.stopped ? { [totals.stopped]: true } : makeUnitResponse(assignment, totals, "cpu");
}

function gpuTimeout(promise, operation, timeoutMs = 30_000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`WebGPU ${operation} timed out after ${timeoutMs} ms`)), timeoutMs);
  })]).finally(() => clearTimeout(timer));
}

async function waitForGpuReadback(readbackPromise) {
  let cancel;
  const cancelledPromise = new Promise(resolve => {
    if (cancelled) resolve(false);
    else { cancel = () => resolve(false); cancelWaiters.add(cancel); }
  });
  try {
    return await Promise.race([gpuTimeout(readbackPromise, "readback"), cancelledPromise]);
  } finally {
    if (cancel) cancelWaiters.delete(cancel);
  }
}

async function solveAssignedUnitGpuWide(assignment, stopCheck, intensity, progressIntervalMs = 10_000,
  requestedBatchSize = 1_048_576, { searchNeighbours = true, neighbourJobTargetMs,
    neighbourScoreLimit } = {}) {
  const length = assignment.length;
  if (length !== 16) throw new RangeError("wide WebGPU assigned-range search requires length 16");
  const start = BigInt(assignment.interval.startId);
  const end = BigInt(assignment.interval.endId);
  const domainEnd = 1n << 64n;
  const suffixSize = 1n << 36n;
  if (start < 0n || end <= start || end > domainEnd) throw new RangeError("invalid assigned interval");
  const prefixStart = (start >> 36n) << 36n;
  const prefixEnd = prefixStart + suffixSize;
  if (start < prefixStart || end > prefixEnd)
    throw new RangeError("assigned interval crosses its seven-nibble prefix range");
  const minimumEffectiveLength = minimumWideGpuEffectiveLength(start, end);
  if (!self.navigator?.gpu) throw new Error("WebGPU is unavailable in this worker");

  const adapter = await gpuTimeout(self.navigator.gpu.requestAdapter(), "adapter request");
  if (!adapter) throw new Error("No usable WebGPU adapter");
  let device;
  let gpuTimestampUnavailableReason = "GPU timestamp profiling was not requested";
  if (tracePerformanceEnabled) {
    if (adapter.features.has("timestamp-query")) {
      try {
        device = await gpuTimeout(adapter.requestDevice({ requiredFeatures: ["timestamp-query"] }), "device request");
        gpuTimestampUnavailableReason = null;
      } catch (error) {
        gpuTimestampUnavailableReason = `timestamp-query device request failed: ${error.message}`;
      }
    } else gpuTimestampUnavailableReason = "The WebGPU adapter does not support timestamp-query";
  }
  device ??= await gpuTimeout(adapter.requestDevice(), "device request");
  // A batch is bounded at 1M: 4 MiB candidate words, at most 336 KiB of
  // 21-word tile summaries (352 KiB in round-profiling mode), 8 MiB compacted records, and 4,096 groups.
  // Those sizes fit the WebGPU default storage binding limits while keeping
  // progress/cancellation responsive between batches.
  const batchLimit = Math.max(1024, Math.min(WIDE_GPU_MAX_BATCH_SIZE,
    Math.floor(Number(requestedBatchSize) || WIDE_GPU_MAX_BATCH_SIZE)));
  // Start with a short calibration batch, then grow toward a four-second
  // end-to-end batch. This provides a real throughput sample quickly while
  // keeping progress responsive without yielding inside the compute shader.
  // `requestedBatchSize` remains an upper bound.
  const targetBatchMs = 4_000;
  let batchSize = Math.min(batchLimit, 1_024);
  const totals = createUnitTotals();
  const maxBatchLayout = wideGpuBatchLayout(batchLimit, tracePerformanceEnabled);
  const summaryBytes = maxBatchLayout.summaryBytes;
  const scanBytes = maxBatchLayout.scanBytes;
  let searchUniform, tileUniform, candidateResults, candidateIds, tileSummaries, summaryReadback;
  let bestScores, scanData, compactRecords, compactReadback, scanReadback;
  let summaryMapped = false, compactMapped = false, scanMapped = false;
  let heartbeatTimer;
  let gpuCandidates = 0;
  let neighbours;
  let gpuNeighbourCandidates = 0;
  let gpuNeighbourProblem = null;
  let gpuWinnerGroups = 0;
  let gpuWinnerListMs = 0;
  let gpuFallbackCandidates = 0;
  let gpuFirstPassMs = 0;
  let gpuSecondPassMs = 0;
  let gpuSummaryMs = 0;
  let gpuCompactionMs = 0;
  let wasmFallbackMs = 0;
  const gpuTimestampPassLimit = 128;
  const gpuTimestampSamples = [];
  let gpuTimestampQuerySet;
  let gpuTimestampResolveBuffer;
  let gpuTimestampReadbackBuffer;
  let gpuTimestampQueryCount = 0;
  let gpuBatchIndex = -1;
  if (tracePerformanceEnabled && device.features.has("timestamp-query")) {
    try {
      gpuTimestampQuerySet = device.createQuerySet({ type: "timestamp", count: gpuTimestampPassLimit * 2 });
      gpuTimestampResolveBuffer = device.createBuffer({ size: gpuTimestampPassLimit * 16,
        usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
      gpuTimestampReadbackBuffer = device.createBuffer({ size: gpuTimestampPassLimit * 16,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    } catch (error) {
      gpuTimestampUnavailableReason = `timestamp-query resources could not be created: ${error.message}`;
      gpuTimestampQuerySet?.destroy();
      gpuTimestampResolveBuffer?.destroy();
      gpuTimestampReadbackBuffer?.destroy();
      gpuTimestampQuerySet = undefined;
      gpuTimestampResolveBuffer = undefined;
      gpuTimestampReadbackBuffer = undefined;
    }
  }
  const reserveGpuTimestampPass = (name, candidateCount) => {
    if (!gpuTimestampQuerySet || gpuTimestampQueryCount + 2 > gpuTimestampPassLimit * 2) return undefined;
    const beginningOfPassWriteIndex = gpuTimestampQueryCount++;
    const endOfPassWriteIndex = gpuTimestampQueryCount++;
    gpuTimestampSamples.push({ name, batchIndex: gpuBatchIndex, candidateCount,
      beginningOfPassWriteIndex, endOfPassWriteIndex });
    return { querySet: gpuTimestampQuerySet, beginningOfPassWriteIndex, endOfPassWriteIndex };
  };
  const readGpuTimestampProfile = async () => {
    if (!gpuTimestampQuerySet) return { supported: false, reason: gpuTimestampUnavailableReason, samples: [] };
    if (gpuTimestampQueryCount === 0) return { supported: true, samples: [] };
    const readbackTrace = traceStart("GPU timestamp resolve and readback");
    const resolveBytes = gpuTimestampQueryCount * BigInt64Array.BYTES_PER_ELEMENT;
    const encoder = device.createCommandEncoder();
    encoder.resolveQuerySet(gpuTimestampQuerySet, 0, gpuTimestampQueryCount, gpuTimestampResolveBuffer, 0);
    encoder.copyBufferToBuffer(gpuTimestampResolveBuffer, 0, gpuTimestampReadbackBuffer, 0, resolveBytes);
    device.queue.submit([encoder.finish()]);
    await gpuTimeout(gpuTimestampReadbackBuffer.mapAsync(GPUMapMode.READ), "timestamp readback");
    traceEnd(readbackTrace);
    const values = new BigUint64Array(gpuTimestampReadbackBuffer.getMappedRange()).slice(0, gpuTimestampQueryCount);
    gpuTimestampReadbackBuffer.unmap();
    return { supported: true, sampledPasses: gpuTimestampSamples.length,
      limit: gpuTimestampPassLimit,
      samples: gpuTimestampSamples.map(sample => {
        const startNs = values[sample.beginningOfPassWriteIndex];
        const endNs = values[sample.endOfPassWriteIndex];
        const durationNs = endNs >= startNs ? endNs - startNs : null;
        return { name: sample.name, batchIndex: sample.batchIndex, candidateCount: sample.candidateCount,
          ...(sample.outcomes ? { outcomes: sample.outcomes } : {}),
          ...(sample.rounds ? { rounds: sample.rounds } : {}),
          durationNanoseconds: durationNs?.toString() ?? null,
          durationMilliseconds: durationNs === null ? null : Number(durationNs) / 1_000_000 };
      }) };
  };
  let started = 0;
  let completedCandidates = 0n;
  let phase = "preparing";
  let lastHeartbeatAt = 0;
  const reportProgress = (heartbeat = false) => {
    const elapsedSeconds = Math.max((performance.now() - started) / 1000, 0.001);
    self.postMessage({ type: "solve-progress", completed: completedCandidates.toString(), total: (end - start).toString(),
      backend: "webgpu", phase, heartbeat, elapsedSeconds,
      rate: Math.round(Number(completedCandidates) / elapsedSeconds), gpuCandidates, gpuFallbackCandidates,
      gpuNeighbourCandidates, gpuFirstPassMs, gpuSecondPassMs, gpuSummaryMs, gpuCompactionMs, wasmFallbackMs });
    if (heartbeat) lastHeartbeatAt = performance.now();
  };
  try {
    const shaderText = await gpuTimeout(fetch(new URL("./solver-search-wide-tiled.wgsl", import.meta.url)).then(response => {
      if (!response.ok) throw new Error(`could not load solver-search-wide-tiled.wgsl (${response.status})`);
      return response.text();
    }), "shader load");
    const shader = device.createShaderModule({ code: shaderText });
    const info = await gpuTimeout(shader.getCompilationInfo(), "shader compilation");
    const errors = info.messages.filter(message => message.type === "error");
    if (errors.length) throw new Error(`WGSL compilation failed: ${errors.map(error => error.message).join("; ")}`);
    const pipelines = Object.fromEntries(["count_kept", "scan_tiles", "scatter_kept"].map(entryPoint =>
      [entryPoint, device.createComputePipeline({ layout: "auto", compute: { module: shader, entryPoint } })]));
    pipelines.search = device.createComputePipeline({ layout: "auto",
      compute: { module: shader, entryPoint: "search", constants: { PROFILE_ROUNDS: tracePerformanceEnabled ? 1 : 0 } } });
    searchUniform = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    tileUniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    candidateResults = device.createBuffer({ size: batchLimit * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    candidateIds = device.createBuffer({ size: batchLimit * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    tileSummaries = device.createBuffer({ size: summaryBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    summaryReadback = device.createBuffer({ size: summaryBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    bestScores = device.createBuffer({ size: 16 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    scanData = device.createBuffer({ size: scanBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    compactRecords = device.createBuffer({ size: batchLimit * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    compactReadback = device.createBuffer({ size: batchLimit * 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    scanReadback = device.createBuffer({ size: scanBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const searchBind = device.createBindGroup({ layout: pipelines.search.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: searchUniform } },
      { binding: 1, resource: { buffer: candidateResults } },
      { binding: 2, resource: { buffer: tileSummaries } },
      { binding: 3, resource: { buffer: candidateIds } },
    ] });
    const countBind = device.createBindGroup({ layout: pipelines.count_kept.getBindGroupLayout(1), entries: [
      { binding: 0, resource: { buffer: tileUniform } },
      { binding: 1, resource: { buffer: candidateResults } },
      { binding: 2, resource: { buffer: bestScores } },
      { binding: 3, resource: { buffer: scanData } },
    ] });
    const scanBind = device.createBindGroup({ layout: pipelines.scan_tiles.getBindGroupLayout(1), entries: [
      { binding: 0, resource: { buffer: tileUniform } },
      { binding: 3, resource: { buffer: scanData } },
    ] });
    const scatterBind = device.createBindGroup({ layout: pipelines.scatter_kept.getBindGroupLayout(1), entries: [
      { binding: 0, resource: { buffer: tileUniform } },
      { binding: 1, resource: { buffer: candidateResults } },
      { binding: 2, resource: { buffer: bestScores } },
      { binding: 3, resource: { buffer: scanData } },
      { binding: 4, resource: { buffer: compactRecords } },
    ] });
    const dispatchSearch = async (batchStart, count, { ids, profileName = "search" } = {}) => {
      const reason = stopCheck();
      if (reason) return { stop: reason };
      if (ids) device.queue.writeBuffer(candidateIds, 0, encodeWideGpuCandidateIds(ids));
      const { lo, hi } = splitU64(batchStart.toString());
      const { tileCount: groupCount, summaryBytes: batchSummaryBytes } = wideGpuBatchLayout(count, tracePerformanceEnabled);
      device.queue.writeBuffer(searchUniform, 0, new Uint32Array([lo, hi, count, 16, 0, ids ? 1 : 0]));
      const passStarted = performance.now();
      const encoder = device.createCommandEncoder();
      const timestampWrites = reserveGpuTimestampPass(profileName, count);
      const pass = encoder.beginComputePass(timestampWrites ? { timestampWrites } : undefined);
      pass.setPipeline(pipelines.search);
      pass.setBindGroup(0, searchBind);
      pass.dispatchWorkgroups(groupCount);
      pass.end();
      encoder.copyBufferToBuffer(tileSummaries, 0, summaryReadback, 0, batchSummaryBytes);
      const readbackTrace = traceStart("WebGPU search submit to summary readback");
      device.queue.submit([encoder.finish()]);
      const mappedSuccessfully = await waitForGpuReadback(summaryReadback.mapAsync(GPUMapMode.READ).then(() => true));
      traceEnd(readbackTrace);
      if (!mappedSuccessfully) return { stop: "cancelled" };
      summaryMapped = true;
      const summaryStarted = performance.now();
      const mergeTrace = traceStart("WebGPU summary merge");
      const summary = mergeWideGpuTileSummaries(new Uint32Array(summaryReadback.getMappedRange()), groupCount,
        tracePerformanceEnabled);
      traceEnd(mergeTrace);
      gpuSummaryMs += performance.now() - summaryStarted;
      summaryReadback.unmap();
      summaryMapped = false;
      if (ids) gpuSecondPassMs += performance.now() - passStarted;
      else gpuFirstPassMs += performance.now() - passStarted;
      return { bestByLength: summary.bestByLength, counts: summary.outcomes,
        ...(tracePerformanceEnabled ? { tileMaxRounds: summary.tileMaxRounds } : {}),
        pendingCount: summary.pendingCount, groupCount, batchSummaryBytes };
    };

    const compactBatch = async (count, summary) => {
      const stopped = stopCheck();
      if (stopped) return { stop: stopped };
      const { groupCount } = summary;
      const compactionStarted = performance.now();
      device.queue.writeBuffer(tileUniform, 0, new Uint32Array([count, groupCount, 0, 0]));
      device.queue.writeBuffer(bestScores, 0, summary.bestByLength);
      const encoder = device.createCommandEncoder();
      const countTimestampWrites = reserveGpuTimestampPass("compaction count", count);
      const countPass = encoder.beginComputePass(countTimestampWrites ? { timestampWrites: countTimestampWrites } : undefined);
      countPass.setPipeline(pipelines.count_kept);
      countPass.setBindGroup(1, countBind);
      countPass.dispatchWorkgroups(groupCount);
      countPass.end();
      const scanTimestampWrites = reserveGpuTimestampPass("compaction scan", count);
      const scanPass = encoder.beginComputePass(scanTimestampWrites ? { timestampWrites: scanTimestampWrites } : undefined);
      scanPass.setPipeline(pipelines.scan_tiles);
      scanPass.setBindGroup(1, scanBind);
      scanPass.dispatchWorkgroups(1);
      scanPass.end();
      const scatterTimestampWrites = reserveGpuTimestampPass("compaction scatter", count);
      const scatterPass = encoder.beginComputePass(scatterTimestampWrites ? { timestampWrites: scatterTimestampWrites } : undefined);
      scatterPass.setPipeline(pipelines.scatter_kept);
      scatterPass.setBindGroup(1, scatterBind);
      scatterPass.dispatchWorkgroups(groupCount);
      scatterPass.end();
      encoder.copyBufferToBuffer(compactRecords, 0, compactReadback, 0, count * 8);
      encoder.copyBufferToBuffer(scanData, 0, scanReadback, 0, groupCount * 8 + 4);
      const readbackTrace = traceStart("WebGPU compaction submit to readback");
      device.queue.submit([encoder.finish()]);
      const completed = await waitForGpuReadback(Promise.all([
        compactReadback.mapAsync(GPUMapMode.READ), scanReadback.mapAsync(GPUMapMode.READ),
      ]).then(() => true));
      traceEnd(readbackTrace);
      if (!completed) return { stop: "cancelled" };
      compactMapped = true;
      scanMapped = true;
      const scan = new Uint32Array(scanReadback.getMappedRange());
      const outputCount = scan[groupCount * 2];
      if (outputCount > count) throw new Error(`WebGPU compacted ${outputCount} results from ${count} candidates`);
      const copyTrace = traceStart("WebGPU compacted result copy");
      const compacted = Uint32Array.from(new Uint32Array(compactReadback.getMappedRange(), 0, outputCount * 2));
      traceEnd(copyTrace);
      compactReadback.unmap();
      compactMapped = false;
      scanReadback.unmap();
      scanMapped = false;
      gpuCompactionMs += performance.now() - compactionStarted;
      return { compacted, outputCount };
    };

    // Confirm both terminal classes and 64-bit nibble decoding directly on the
    // GPU before using any GPU outcome for campaign work.
    const fixtureId = 0x8000_0000_0000_0000n;
    const gpuFixture = await dispatchSearch(fixtureId, 1, { profileName: "validation fixture" });
    if (gpuFixture.stop) return { [gpuFixture.stop]: true };
    if (gpuFixture.counts[1] !== 1 || gpuFixture.bestByLength[0] !== 1)
      throw new Error("WebGPU length-16 halt fixture did not halt with score 1");
    const cycleFixture = await dispatchSearch(0x80d2_0000_0000_0000n, 1, { profileName: "validation fixture" });
    if (cycleFixture.stop) return { [cycleFixture.stop]: true };
    if (cycleFixture.counts[2] !== 1)
      throw new Error("WebGPU length-16 fixed-point fixture was not classified as a cycle");
    gpuFirstPassMs = 0;
    gpuSummaryMs = 0;

    const total = end - start;
    started = performance.now();
    lastHeartbeatAt = started;
    const heartbeatMs = Math.max(10, Math.min(10_000, Number(progressIntervalMs) || 10_000));
    heartbeatTimer = setInterval(() => {
      if (performance.now() - lastHeartbeatAt >= heartbeatMs) reportProgress(true);
    }, Math.min(1_000, heartbeatMs));
    const addOutcomes = ([pruned, halted, cycled, errors]) => {
      totals.pruned += BigInt(pruned);
      totals.halted += BigInt(halted);
      totals.cycled += BigInt(cycled);
      totals.errors += BigInt(errors);
    };

    // Runs every program in the interval and records its totals and winners. With
    // `winnerGroups` the totals are already counted, and only final winners are recorded.
    const searchEach = async (from, to, winnerGroups = null) => {
      const searched = { outcomes: [0, 0, 0, 0], bestByLength: new Uint32Array(16) };
      for (let batchStart = from; batchStart < to;) {
        gpuBatchIndex++;
        const batchTrace = traceStart("WebGPU batch host processing");
        const count = Number((to - batchStart) < BigInt(batchSize) ? to - batchStart : BigInt(batchSize));
        const batchStartedAt = performance.now();
        phase = "webgpu-batch";
        const result = await dispatchSearch(batchStart, count);
        if (result.stop) return { stop: result.stop };
        const searchProfileSample = gpuTimestampSamples.at(-1);
        if (searchProfileSample?.name === "search" && searchProfileSample.batchIndex === gpuBatchIndex) {
          searchProfileSample.outcomes = { pruned: result.counts[0], halted: result.counts[1],
            cycled: result.counts[2], errors: result.counts[3], unresolved: result.pendingCount };
          const tileRounds = Array.from(result.tileMaxRounds ?? []).sort((a, b) => a - b);
          const percentile = p => tileRounds.length === 0 ? 0 : tileRounds[Math.min(tileRounds.length - 1, Math.floor((tileRounds.length - 1) * p))];
          searchProfileSample.rounds = { max: tileRounds.at(-1) ?? 0,
            tileMaxP50: percentile(0.5), tileMaxP95: percentile(0.95),
            meanTileMax: tileRounds.length === 0 ? 0 : tileRounds.reduce((sum, value) => sum + value, 0) / tileRounds.length };
        }
        if (result.counts.reduce((sum, outcome) => sum + outcome, 0) !== count)
          throw new Error(`WebGPU tile summary accounted for ${result.counts.reduce((sum, outcome) => sum + outcome, 0)} of ${count} candidates`);
        if (result.counts[4] !== result.pendingCount)
          throw new Error(`WebGPU tile summary reported ${result.counts[4]} unresolved candidates, expected ${result.pendingCount}`);
        if (result.pendingCount !== 0)
          throw new Error(`WebGPU exact loop detection left ${result.pendingCount} unresolved candidates`);
        if (!winnerGroups) gpuCandidates += count;
        result.counts.slice(0, 4).forEach((outcome, index) => { searched.outcomes[index] += outcome; });
        searched.bestByLength = mergeWideGpuBestScores(searched.bestByLength, result.bestByLength);
        // The tile summaries include exact per-effective-length maxima and the
        // terminal counts. When every retained candidate is strictly below an
        // already-recorded winner (or falls under the established long-program
        // score filter), IDs cannot affect the response, so avoid the full
        // count/scan/scatter/readback sequence for this batch.
        let combined;
        if (winnerGroups ? !winnerGroups.hasWinner(result.bestByLength)
          : canSkipWideGpuCompaction(result.bestByLength, totals.winnersByLength, minimumEffectiveLength)) {
          combined = { terminalCounts: result.counts.slice(0, 4), winners: [], unlisted: [] };
        } else {
          const compactedResult = await compactBatch(count, result);
          if (compactedResult.stop) return { stop: compactedResult.stop };
          const firstRows = splitWideGpuCompactedRows(compactedResult.compacted, compactedResult.outputCount, batchStart);
          if (firstRows.unresolved.length !== result.pendingCount)
            throw new Error(`WebGPU compacted ${firstRows.unresolved.length} of ${result.pendingCount} unresolved candidates`);
          if (firstRows.unresolved.length !== 0)
            throw new Error(`WebGPU exact loop detection compacted ${firstRows.unresolved.length} unresolved candidates`);
          combined = combineWideGpuPasses({ first: result, firstRows });
        }
        if (!winnerGroups) addOutcomes(combined.terminalCounts);
        for (const item of combined.winners) {
          const { candidateId } = item;
          if (item.effectiveLength !== effectiveLengthForId(candidateId, length))
            throw new Error(`WebGPU compacted effective length ${item.effectiveLength} for candidate ${candidateId}`);
          recordUnitWinner(totals, candidateId, length, BigInt(item.outputScore));
        }
        for (const { effectiveLength, outputScore, count: ties } of combined.unlisted) {
          const bucket = totals.winnersByLength[String(effectiveLength)];
          if (bucket?.bestScore === BigInt(outputScore)) bucket.tiedPrograms += BigInt(ties);
        }
        if (!winnerGroups) completedCandidates += BigInt(count);
        batchStart += BigInt(count);
        phase = "webgpu-batch";
        const batchElapsedMs = Math.max(1, performance.now() - batchStartedAt);
        const growthFactor = Math.max(0.5, Math.min(8, targetBatchMs / batchElapsedMs));
        batchSize = Math.max(1024, Math.min(batchLimit, Math.floor(count * growthFactor)));
        reportProgress(performance.now() - lastHeartbeatAt >= heartbeatMs);
        await new Promise(resolve => setTimeout(resolve, 0));
        traceEnd(batchTrace);
      }
      return searched;
    };

    const whole = searchNeighbours && !tracePerformanceEnabled && batchLimit === NEIGHBOUR_BLOCK_SIZE
      ? wholeNeighbourBlocks(start, end) : null;
    let at = start;
    if (whole) {
      const checkEnd = whole.from + BigInt(NEIGHBOUR_BLOCK_SIZE);
      const head = await searchEach(start, whole.from);
      if (head.stop) return { [head.stop]: true };
      const expected = await searchEach(whole.from, checkEnd);
      if (expected.stop) return { [expected.stop]: true };
      at = checkEnd;
      const winnerGroups = createWinnerGroups(totals.winnersByLength);
      if (at < whole.to) try {
        const code = await gpuTimeout(fetch(new URL("./solver-search-neighbours.wgsl", import.meta.url)).then(response => {
          if (!response.ok) throw new Error(`could not load solver-search-neighbours.wgsl (${response.status})`);
          return response.text();
        }), "shader load");
        neighbours = await gpuTimeout(createNeighbourSearch(device, code, { waitForReadback: waitForGpuReadback,
          scoreLimit: neighbourScoreLimit }),
          "neighbour search setup");
        // Search the first whole block both ways, so a GPU or driver that gets the
        // newer search wrong is caught before any of its totals are used.
        const check = await neighbours.search([{ first: whole.from, blocks: 1 }], stopCheck);
        if (check.stop) return { [check.stop]: true };
        const [{ outcomes, bestByLength }] = check.groups;
        if (outcomes.join() !== expected.outcomes.join() || bestByLength.join() !== expected.bestByLength.join())
          throw new Error("the neighbour search gave different totals for the first block");
        for (let blocks = 1; at < whole.to;) {
          phase = "webgpu-batch";
          const jobStarted = performance.now();
          const job = await neighbours.search(neighbourJobGroups(at, whole.to, blocks, neighbours.groupBlocks), stopCheck);
          if (job.stop) return { [job.stop]: true };
          const jobMs = performance.now() - jobStarted;
          gpuFirstPassMs += jobMs;
          blocks = nextNeighbourJobBlocks(blocks, jobMs, neighbours.maxJobBlocks, neighbourJobTargetMs);
          for (const group of job.groups) {
            const count = group.blocks * NEIGHBOUR_BLOCK_SIZE;
            winnerGroups.note(group);
            addOutcomes(group.outcomes);
            gpuCandidates += count;
            gpuNeighbourCandidates += count;
            completedCandidates += BigInt(count);
            at = group.first + BigInt(count);
          }
          reportProgress(performance.now() - lastHeartbeatAt >= heartbeatMs);
        }
      } catch (error) {
        // `at` is where complete totals end, so the older search can carry on from there.
        gpuNeighbourProblem = error?.message ?? String(error);
        console.warn(`Using the older WebGPU search: ${gpuNeighbourProblem}`);
      }
      // The neighbour search only counts, so run the groups that hold winners one by one
      // to list them. Winners are listed in ID order, so this comes before the rest.
      const listingStarted = performance.now();
      for (const { first, blocks } of winnerGroups.groups()) {
        const listed = await searchEach(first, first + BigInt(blocks * NEIGHBOUR_BLOCK_SIZE), winnerGroups);
        if (listed.stop) return { [listed.stop]: true };
        gpuWinnerGroups++;
      }
      winnerGroups.checkListed(totals.winnersByLength);
      gpuWinnerListMs = performance.now() - listingStarted;
    }
    const rest = await searchEach(at, end);
    if (rest.stop) return { [rest.stop]: true };
    const reason = stopCheck();
    if (reason) return { [reason]: true };
    reportProgress();
    const elapsedSeconds = Math.max((performance.now() - started) / 1000, 0.001);
    const gpuTimestampProfile = await readGpuTimestampProfile();
    return { ...(await makeUnitResponse(assignment, totals, "webgpu")), gpuCandidates, gpuFallbackCandidates,
      gpuNeighbourCandidates, gpuNeighbourProblem, gpuWinnerGroups, gpuWinnerListMs,
      gpuFirstPassMs, gpuSecondPassMs, gpuSummaryMs, gpuCompactionMs, wasmFallbackMs,
      gpuTimestampProfile,
      benchmarkElapsedSeconds: elapsedSeconds, benchmarkCandidateCount: Number(total),
      benchmarkCandidatesPerSecond: Math.round(Number(total) / elapsedSeconds) };
  } finally {
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
    if (summaryMapped) { try { summaryReadback.unmap(); } catch { /* The device may already be lost. */ } }
    if (compactMapped) { try { compactReadback.unmap(); } catch { /* The device may already be lost. */ } }
    if (scanMapped) { try { scanReadback.unmap(); } catch { /* The device may already be lost. */ } }
    neighbours?.destroy();
    gpuTimestampQuerySet?.destroy(); gpuTimestampResolveBuffer?.destroy(); gpuTimestampReadbackBuffer?.destroy();
    searchUniform?.destroy(); tileUniform?.destroy(); candidateResults?.destroy(); candidateIds?.destroy(); tileSummaries?.destroy();
    summaryReadback?.destroy(); bestScores?.destroy(); scanData?.destroy(); compactRecords?.destroy();
    compactReadback?.destroy(); scanReadback?.destroy();
    device.destroy();
  }
}

async function solveAssignedUnitGpu(assignment, stopCheck, intensity, progressIntervalMs, gpuBatchSize, gpuOptions) {
  if (assignment.length !== 16) throw new RangeError("assigned-unit WebGPU supports length 16 only");
  return solveAssignedUnitGpuWide(assignment, stopCheck, intensity,
    progressIntervalMs, gpuBatchSize, gpuOptions);
}

async function solveAssignedUnit(assignment, remainingMs, deadlineEpochMs, backend, intensity, progressIntervalMs,
  gpuBatchSize, gpuOptions) {
  const stopCheck = makeUnitStopCheck(remainingMs, deadlineEpochMs);
  const stopReason = () => {
    const reason = stopCheck();
    return reason ? { [reason]: true } : null;
  };
  return evaluateAssignedUnitBackend({ backend,
    gpu: () => solveAssignedUnitGpu(assignment, stopCheck, intensity, progressIntervalMs, gpuBatchSize, gpuOptions),
    cpu: () => solveAssignedUnitCpu(assignment, stopCheck, intensity),
    stopReason });
}

self.onmessage = async ({ data }) => {
  if (data.type === "cancel") {
    cancelled = true;
    for (const resolve of cancelWaiters) resolve();
    return;
  }
  cancelled = false;
  tracePerformanceEnabled = data.type === "solve-unit" && data.tracePerformance === true;
  const taskTrace = traceStart("solve-unit worker task");
  try {
    if (data.type === "solve-unit") {
      const result = await solveAssignedUnit(data.assignment, data.remainingMs, data.deadlineEpochMs,
        data.backend ?? "auto", data.intensity ?? "balanced", data.progressIntervalMs, data.gpuBatchSize, data.gpuOptions);
      if (result.cancelled)
        self.postMessage({ type: "solve-cancelled", poolProtocolVersion: data.poolProtocolVersion, chunkId: data.chunkId });
      else if (result.expired) self.postMessage({ type: "solve-time-expired", poolProtocolVersion: data.poolProtocolVersion, chunkId: data.chunkId });
      else self.postMessage({ type: "solve-result", poolProtocolVersion: data.poolProtocolVersion, chunkId: data.chunkId, ...result });
      return;
    }
    const cpu = await runCpu(data.id, data.length, data.cpuBudget ?? 10_000);
    if (!cpu.cancelled) self.postMessage({ type: "result", backend: "wasm", ...cpu });
  } catch (error) {
    self.postMessage({ type: "error", message: error?.stack || String(error) });
  } finally {
    traceEnd(taskTrace);
    tracePerformanceEnabled = false;
  }
};
