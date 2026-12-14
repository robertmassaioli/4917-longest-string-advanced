import createMachine from "./wasm/machine.js";
import { decodeProgramId, splitU64 } from "./candidate-range.js";
import { COMPLETION_BATCH_SIZE, COMPLETION_MAX_OUTSTANDING, WasmCompletionPool,
  mergeWasmCompletion } from "./wasm-completion-pool.js";
import { evaluateAssignedUnitBackend } from "./assigned-unit-backend.js";
import { shouldReportAssignedCpuProgress, shouldYieldAssignedCpu } from "./assigned-cpu-progress.js";
import { WIDE_GPU_MAX_BATCH_SIZE, mergeWideGpuTileSummaries, wideGpuBatchLayout,
  splitWideGpuCompactedRows, encodeWideGpuCandidateIds, combineWideGpuPasses,
  shouldRecordWideWinner, canSkipWideGpuCompaction, minimumWideGpuEffectiveLength } from "./wide-gpu-reduction.js";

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

function waitForJobsOrCancel(jobs) {
  if (cancelled) return Promise.resolve(false);
  let resolveCancellation;
  const cancellation = new Promise((resolve) => { resolveCancellation = () => resolve(false); });
  cancelWaiters.add(resolveCancellation);
  return Promise.race([Promise.all(jobs).then(() => true), cancellation])
    .finally(() => cancelWaiters.delete(resolveCancellation));
}

async function machine() {
  machinePromise ??= createMachine();
  return machinePromise;
}

async function searchRangeCpu(length, chunkSize, extra = {}, requestedInterval = null) {
  if (length > 8) throw new RangeError("WASM CPU range search supports lengths 1 through 8");
  const Module = await machine();
  const domain = 1n << BigInt(4 * length);
  const firstNonzero = 1n << BigInt(4 * (length - 1));
  const intervalStart = requestedInterval ? BigInt(requestedInterval.startId) : firstNonzero;
  const intervalEnd = requestedInterval ? BigInt(requestedInterval.endId) : domain;
  if (intervalStart < firstNonzero || intervalEnd <= intervalStart || intervalEnd > domain)
    throw new RangeError("WASM search interval is invalid for the declared program length");
  const total = intervalEnd - intervalStart;
  const outputPtr = Module._malloc(40);
  const totals = { processed: 0, staticallyPruned: 0, halted: 0, cycled: 0, errors: 0,
    best: 1n, winners: 0, firstWinner: null };
  const started = performance.now();
  try {
    for (let start = intervalStart; start < intervalEnd;) {
      if (cancelled) return;
      const count = Math.min(chunkSize, Number(intervalEnd - start));
      if (length <= 6) {
        if (!Module._i4917_search_range(length, Number(start), count, outputPtr))
          throw new Error("WASM search rejected the candidate range");
      } else {
        // Seven-nibble IDs still fit uint32, while the native contiguous-range
        // entry point is limited to six. Feed equivalent batches through the
        // exact arbitrary-ID aggregate evaluator instead.
        const ids = new Uint32Array(count);
        for (let offset = 0; offset < count; offset++) ids[offset] = Number(start + BigInt(offset));
        const idsPtr = Module._malloc(ids.byteLength);
        try {
          Module.HEAPU8.set(new Uint8Array(ids.buffer), idsPtr);
          if (!Module._i4917_search_ids(length, idsPtr, count, outputPtr))
            throw new Error("WASM search rejected the candidate batch");
        } finally { Module._free(idsPtr); }
      }
      const values = new Uint32Array(Module.HEAPU8.buffer, outputPtr, 10);
      totals.processed += values[0];
      totals.staticallyPruned += values[1];
      totals.halted += values[2];
      totals.cycled += values[3];
      totals.errors += values[4];
      const best = (BigInt(values[6]) << 32n) | BigInt(values[5]);
      const winners = values[7];
      const firstWinner = values[8];
      if (winners > 0 && best > totals.best) {
        totals.best = best;
        totals.winners = winners;
        totals.firstWinner = firstWinner;
      } else if (winners > 0 && best === totals.best) {
        totals.winners += winners;
        if (totals.firstWinner === null) totals.firstWinner = firstWinner;
      }
      start += BigInt(count);
      if (totals.processed % (chunkSize * 8) < count || start === intervalEnd) {
        const seconds = Math.max((performance.now() - started) / 1000, 0.001);
        self.postMessage({ type: "search-progress", processed: totals.processed,
          total: Number(total), backend: "wasm-cpu-packed-aggregate", elapsedSeconds: seconds,
          rate: Math.round(totals.processed / seconds) });
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const seconds = (performance.now() - started) / 1000;
    self.postMessage({ type: "search-result", result: {
      schema: "4917-browser-search-v1",
      backend: "wasm-cpu-packed-aggregate",
      ...extra,
      length,
      searchSpaceSize: total.toString(),
      candidateIdsVisited: totals.processed,
      candidateIdsPerSecond: Math.round(totals.processed / seconds),
      elapsedSeconds: Number(seconds.toFixed(6)),
      candidateIdsEvaluated: totals.processed - totals.staticallyPruned,
      candidateEvaluationsPerSecond: Math.round((totals.processed - totals.staticallyPruned) / seconds),
      staticallyPruned: totals.staticallyPruned,
      skippedZeroLeadingIds: requestedInterval ? 0 : Number(firstNonzero),
      halted: totals.halted,
      cycled: totals.cycled,
      errors: totals.errors,
      bestOutputCharacters: totals.best.toString(),
      winnerCount: totals.winners,
      firstWinnerId: totals.firstWinner === null ? null : String(totals.firstWinner),
      firstWinnerProgram: totals.firstWinner === null ? null : decodeProgramId(String(totals.firstWinner), length).slice(0, length),
    } });
  } finally {
    Module._free(outputPtr);
  }
}

function addCandidate(totals, record) {
  if (record.status === 4) { totals.staticallyPruned++; return; }
  if (record.status === 0) {
    totals.halted++;
    const score = (BigInt(record.outputHi) << 32n) | BigInt(record.outputLo);
    if (score > totals.best) { totals.best = score; totals.winners = 1; totals.firstWinner = record.id; }
    else if (score === totals.best) {
      if (totals.firstWinner === null || record.id < totals.firstWinner) totals.firstWinner = record.id;
      totals.winners++;
    }
  } else if (record.status === 1) totals.cycled++;
  else if (record.status === 3) totals.errors++;
}

function mergeWinnerSummary(totals, outputLo, outputHi, winners, firstWinner) {
  if (!winners) return;
  const score = (BigInt(outputHi) << 32n) | BigInt(outputLo);
  if (score > totals.best) {
    totals.best = score;
    totals.winners = winners;
    totals.firstWinner = firstWinner;
  } else if (score === totals.best) {
    totals.winners += winners;
    if (totals.firstWinner === null || firstWinner < totals.firstWinner)
      totals.firstWinner = firstWinner;
  }
}

async function searchRangeGpu(length, chunkSize, diagnosticsEnabled = false) {
  if (!self.navigator?.gpu) throw new Error("WebGPU unavailable in this worker");
  const adapter = await self.navigator.gpu.requestAdapter();
  if (!adapter) throw new Error("No usable WebGPU adapter");
  const device = await adapter.requestDevice();
  const shaderText = await (await fetch(new URL("./solver-search.wgsl", import.meta.url))).text();
  const module = device.createShaderModule({ code: shaderText });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((message) => message.type === "error");
  if (errors.length) { device.destroy(); throw new Error(`WGSL compilation failed: ${errors.map((e) => e.message).join("; ")}`); }
  const pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "search" } });
  const domain = 1n << BigInt(4 * length);
  const firstNonzero = 1n << BigInt(4 * (length - 1));
  const total = Number(domain - firstNonzero);
  const totals = { processed: 0, staticallyPruned: 0, halted: 0, cycled: 0, errors: 0,
    best: 1n, winners: 0, firstWinner: null, gpuCandidates: 0, gpuFallbackCandidates: 0 };
  const started = performance.now();
  const diagnostics = { gpuReadbackWaitMs: 0, summaryMergeMs: 0, fallbackWasmMs: 0,
    fallbackJobs: 0, fallbackCandidates: 0 };
  const completionJobs = new Set();
  let completionError = null;
  let pool = null;
  const slots = [];
  const inFlight = [];
  const groupsPerChunk = Math.ceil(chunkSize / 64);
  const maxOutputBytes = (4 + groupsPerChunk * 8 + chunkSize) * 4;
  let nextStart = firstNonzero;

  function submitBatch(slot) {
    if (nextStart >= domain) return false;
    const count = Number((domain - nextStart) < BigInt(chunkSize) ? domain - nextStart : BigInt(chunkSize));
    const startId = Number(nextStart);
    const groups = Math.ceil(count / 64);
    const summaryWords = 4 + groups * 8;
    const outputBytes = (summaryWords + count) * 4;
    device.queue.writeBuffer(slot.uniform, 0, new Uint32Array([startId, count, length, 256]));
    const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: slot.uniform } },
      { binding: 1, resource: { buffer: slot.output, offset: 0, size: outputBytes } },
    ] });
    const encoder = device.createCommandEncoder();
    encoder.clearBuffer(slot.output, 0, 4);
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline); pass.setBindGroup(0, bind);
    pass.dispatchWorkgroups(groups); pass.end();
    encoder.copyBufferToBuffer(slot.output, 0, slot.readback, 0, outputBytes);
    const submittedAt = performance.now();
    device.queue.submit([encoder.finish()]);
    const batch = { slot, count, startId, groups, summaryWords, outputBytes, submittedAt,
      mapPromise: slot.readback.mapAsync(GPUMapMode.READ).then(() => { slot.mapped = true; }) };
    inFlight.push(batch);
    nextStart += BigInt(count);
    return true;
  }

  async function submitCompletion(ids) {
    while (pool.outstanding >= COMPLETION_MAX_OUTSTANDING) {
      if (completionError) throw completionError;
      if (!await waitForJobsOrCancel(completionJobs)) return false;
      if (completionError) throw completionError;
    }
    if (cancelled) return false;
    const task = pool.submit(length, ids);
    let tracked;
    tracked = task.then(({ values, elapsedMs }) => {
      mergeWasmCompletion(totals, values, false);
      totals.gpuFallbackCandidates += values[0];
      diagnostics.fallbackWasmMs += elapsedMs;
      diagnostics.fallbackJobs++;
      diagnostics.fallbackCandidates += values[0];
    }).catch((error) => { completionError ??= error; })
      .finally(() => completionJobs.delete(tracked));
    completionJobs.add(tracked);
    return true;
  }

  try {
    if (length > 6) pool = new WasmCompletionPool();
    const slotCount = length > 6 ? 3 : 1;
    for (let i = 0; i < slotCount; ++i) {
      const slot = { mapped: false, uniform: null, output: null, readback: null };
      slots.push(slot);
      slot.uniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      slot.output = device.createBuffer({ size: maxOutputBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
      slot.readback = device.createBuffer({ size: maxOutputBytes,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    }
    for (const slot of slots) submitBatch(slot);
    while (inFlight.length) {
      const batch = inFlight.shift();
      await batch.mapPromise;
      diagnostics.gpuReadbackWaitMs += performance.now() - batch.submittedAt;
      if (cancelled) break;
      const data = new Uint32Array(batch.slot.readback.getMappedRange());
      const summary = data.subarray(0, batch.summaryWords);
      const pendingCount = summary[0];
      const pendingBase = batch.summaryWords;
      const pending = data.subarray(pendingBase, pendingBase + pendingCount);
      const mergeStarted = performance.now();
      for (let group = 0; group < batch.groups; ++group) {
        const offset = 4 + group * 8;
        const [pruned, halted, cycled, errors, bestLo, bestHi, winners, firstWinner] = summary.subarray(offset, offset + 8);
        totals.staticallyPruned += pruned;
        totals.halted += halted;
        totals.cycled += cycled;
        totals.errors += errors;
        if (winners) mergeWinnerSummary(totals, bestLo, bestHi, winners, firstWinner);
      }
      diagnostics.summaryMergeMs += performance.now() - mergeStarted;
      totals.gpuCandidates += batch.count - pendingCount;
      if (pendingCount) {
        if (length <= 6) {
          const Module = await machine();
          const outPtr = Module._malloc(40);
          try {
            for (let i = 0; i < pending.length; ++i) {
              const id = pending[i];
              if (!Module._i4917_search_range(length, id, 1, outPtr)) throw new Error("WASM fallback rejected candidate");
              const values = new Uint32Array(Module.HEAPU8.buffer, outPtr, 10);
              const winnerCount = values[7];
              const record = { id, status: values[2] ? 0 : values[3] ? 1 : values[4] ? 3 : 4,
                outputLo: values[5], outputHi: values[6] };
              if (values[1]) record.status = 4;
              addCandidate(totals, record);
              if (winnerCount > 1) totals.winners += winnerCount - 1;
              totals.gpuFallbackCandidates++;
            }
          } finally { Module._free(outPtr); }
        } else {
          for (let offset = 0; offset < pending.length; offset += COMPLETION_BATCH_SIZE) {
            if (completionError) throw completionError;
            const end = Math.min(offset + COMPLETION_BATCH_SIZE, pending.length);
            const candidateIds = pending.slice(offset, end);
            if (!await submitCompletion(candidateIds)) break;
          }
        }
      }
      batch.slot.readback.unmap();
      batch.slot.mapped = false;
      totals.processed += batch.count;
      if (totals.processed % (chunkSize * 8) < batch.count || totals.processed === total) {
        const seconds = Math.max((performance.now() - started) / 1000, 0.001);
        self.postMessage({ type: "search-progress", processed: totals.processed, total,
          backend: "webgpu+wasm-completion", elapsedSeconds: seconds,
          rate: Math.round(totals.processed / seconds) });
      }
      if (completionError) throw completionError;
      if (!cancelled) submitBatch(batch.slot);
    }
    if (cancelled) return;
    if (!await waitForJobsOrCancel(completionJobs)) return;
    if (completionError) throw completionError;
    const seconds = (performance.now() - started) / 1000;
    if (diagnosticsEnabled) self.postMessage({ type: "search-diagnostics", diagnostics });
    self.postMessage({ type: "search-result", result: {
      schema: "4917-browser-search-v1", backend: "webgpu+wasm-completion", length,
      searchSpaceSize: String(domain), candidateIdsVisited: totals.processed,
      candidateIdsPerSecond: Math.round(totals.processed / seconds), elapsedSeconds: Number(seconds.toFixed(6)),
      candidateIdsEvaluated: totals.processed - totals.staticallyPruned,
      candidateEvaluationsPerSecond: Math.round((totals.processed - totals.staticallyPruned) / seconds),
      staticallyPruned: totals.staticallyPruned, skippedZeroLeadingIds: Number(firstNonzero),
      halted: totals.halted, cycled: totals.cycled, errors: totals.errors,
      bestOutputCharacters: totals.best.toString(), winnerCount: totals.winners,
      firstWinnerId: totals.firstWinner === null ? null : String(totals.firstWinner),
      firstWinnerProgram: totals.firstWinner === null ? null : decodeProgramId(String(totals.firstWinner), length).slice(0, length),
      gpuCandidates: totals.gpuCandidates, gpuFallbackCandidates: totals.gpuFallbackCandidates,
    } });
  } finally {
    await Promise.allSettled(inFlight.map((batch) => batch.mapPromise));
    for (const slot of slots) {
      if (slot.mapped) { slot.readback.unmap(); slot.mapped = false; }
      slot.uniform?.destroy(); slot.output?.destroy(); slot.readback?.destroy();
    }
    if (pool) pool.close(cancelled ? new Error("search cancelled") : undefined);
    await Promise.allSettled(completionJobs);
    device.destroy();
  }
}

async function tryGpu(idText, length, budget) {
  if (!self.navigator?.gpu) return { available: false, reason: "WebGPU unavailable in this worker" };
  const adapter = await self.navigator.gpu.requestAdapter();
  if (!adapter) return { available: false, reason: "No usable WebGPU adapter" };
  const device = await adapter.requestDevice();
  const shaderText = await (await fetch(new URL("./solver.wgsl", import.meta.url))).text();
  const module = device.createShaderModule({ code: shaderText });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((message) => message.type === "error");
  if (errors.length) throw new Error(`WGSL compilation failed: ${errors.map((e) => e.message).join("; ")}`);
  const pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
  const id = splitU64(idText);
  const params = new Uint32Array([id.lo, id.hi, length, Math.min(budget, 256)]);
  const uniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(uniform, 0, params);
  const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
    { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: { buffer: output } },
  ] });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bind);
  pass.dispatchWorkgroups(1);
  pass.end();
  encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
  device.queue.submit([encoder.finish()]);
  await readback.mapAsync(GPUMapMode.READ);
  const [status, steps, outputLo, outputHi] = new Uint32Array(readback.getMappedRange().slice(0));
  readback.unmap();
  device.destroy();
  return { available: true, status, steps: String(steps), outputCharacters: ((BigInt(outputHi) << 32n) | BigInt(outputLo)).toString() };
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

function recordUnitCandidate(totals, id, declaredLength, status, score = 0n) {
  if (status === 0) {
    totals.halted++;
    recordUnitWinner(totals, id, declaredLength, score);
  } else if (status === 1) totals.cycled++;
  else totals.errors++;
}

// GPU tile summaries account for all terminal outcomes in bulk. Compacted
// GPU winners only need to populate winner buckets; incrementing `halted`
// again here would count every retained winner twice.
function recordUnitWinner(totals, id, declaredLength, score) {
  const effectiveLength = effectiveLengthForId(id, declaredLength);
  if (!shouldRecordWideWinner(Number(score), effectiveLength)) return;
  const key = String(effectiveLength);
  const bucket = totals.winnersByLength[key] ??= { bestScore: null, winners: [] };
  if (bucket.bestScore === null || score > bucket.bestScore) {
    bucket.bestScore = score;
    bucket.winners = [{ id: id.toString() }];
  } else if (score === bucket.bestScore) bucket.winners.push({ id: id.toString() });
}

async function makeUnitResponse(assignment, totals, backendUsed, fallbackReason = null) {
  const winnersByLength = Object.fromEntries(Object.keys(totals.winnersByLength)
    .sort((a, b) => Number(a) - Number(b))
    .map(key => [key, { bestScore: totals.winnersByLength[key].bestScore.toString(), winners: totals.winnersByLength[key].winners }]));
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

async function evaluateWasmCandidate(Module, program, outPtr, stopCheck, instructionsPerSlice) {
  const programPtr = Module._malloc(program.length);
  Module.HEAPU8.set(program, programPtr);
  const handle = Module._i4917_resume_create(programPtr, program.length);
  Module._free(programPtr);
  if (!handle) throw new Error("WASM evaluator rejected the candidate");
  try {
    let status = 2;
    while (status === 2) {
      const stopped = stopCheck();
      if (stopped) return stopped;
      Module._i4917_resume_advance_flat(handle, instructionsPerSlice, outPtr);
      status = new Uint32Array(Module.HEAPU8.buffer, outPtr, 6)[0];
      if (status === 2) await new Promise(resolve => setTimeout(resolve, 0));
    }
    const values = new Uint32Array(Module.HEAPU8.buffer, outPtr, 6);
    return { status, steps: (BigInt(values[2]) << 32n) | BigInt(values[1]),
      score: (BigInt(values[4]) << 32n) | BigInt(values[3]) };
  } finally { Module._i4917_resume_destroy(handle); }
}

async function solveAssignedUnitCpu(assignment, stopCheck, intensity) {
  const length = assignment.length;
  if (!Number.isInteger(length) || length < 1 || length > 16) throw new RangeError("assignment length must be 1 through 16");
  const start = BigInt(assignment.interval.startId);
  const end = BigInt(assignment.interval.endId);
  if (start < 0n || end <= start || end > (1n << BigInt(4 * length))) throw new RangeError("invalid assigned interval");
  const Module = await machine();
  const stopped = stopCheck();
  if (stopped) return { [stopped]: true };
  const outPtr = Module._malloc(24);
  const totals = createUnitTotals();
  const instructionsPerSlice = ({ low: 1000, balanced: 10_000, high: 50_000 })[intensity] ?? 10_000;
  let lastYieldAt = performance.now();
  let lastProgressAt = lastYieldAt;
  try {
    let id = start;
    while (id < end) {
      const reason = stopCheck();
      if (reason) return { [reason]: true };
      const effectiveLength = effectiveLengthForId(id, length);
      const program = decodeProgramId(id.toString(), length).slice(0, effectiveLength);
      if (!program.some(op => op === 8 || op === 11 || op === 12)) {
        totals.pruned++;
      } else {
        const evaluated = await evaluateWasmCandidate(Module, program, outPtr, stopCheck, instructionsPerSlice);
        if (typeof evaluated === "string") return { [evaluated]: true };
        recordUnitCandidate(totals, id, length, evaluated.status, evaluated.score);
      }
      id++;
      const completed = id - start;
      const total = end - start;
      const now = performance.now();
      if (shouldReportAssignedCpuProgress(completed, total, now, lastProgressAt)) {
        self.postMessage({ type: "solve-progress", completed: completed.toString(), total: total.toString() });
        lastProgressAt = now;
      }
      if (shouldYieldAssignedCpu(completed, total, now, lastYieldAt)) {
        await new Promise(resolve => setTimeout(resolve, 0));
        lastYieldAt = performance.now();
      }
    }
    const reason = stopCheck();
    if (reason) return { [reason]: true };
    return await makeUnitResponse(assignment, totals, "cpu");
  } finally { Module._free(outPtr); }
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
  requestedBatchSize = 1_048_576) {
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
          ...(sample.floydRounds ? { floydRounds: sample.floydRounds } : {}),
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
      gpuFirstPassMs, gpuSecondPassMs, gpuSummaryMs, gpuCompactionMs, wasmFallbackMs });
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
      compute: { module: shader, entryPoint: "search", constants: { PROFILE_FLOYD_ROUNDS: tracePerformanceEnabled ? 1 : 0 } } });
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
        ...(tracePerformanceEnabled ? { tileMaxFloydRounds: summary.tileMaxFloydRounds } : {}),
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
      throw new Error("WebGPU Floyd length-16 halt fixture did not halt with score 1");
    const cycleFixture = await dispatchSearch(0x80d2_0000_0000_0000n, 1, { profileName: "validation fixture" });
    if (cycleFixture.stop) return { [cycleFixture.stop]: true };
    if (cycleFixture.counts[2] !== 1)
      throw new Error("WebGPU Floyd length-16 fixed-point fixture was not classified as a cycle");
    gpuFirstPassMs = 0;
    gpuSummaryMs = 0;

    const total = end - start;
    started = performance.now();
    lastHeartbeatAt = started;
    const heartbeatMs = Math.max(10, Math.min(10_000, Number(progressIntervalMs) || 10_000));
    heartbeatTimer = setInterval(() => {
      if (performance.now() - lastHeartbeatAt >= heartbeatMs) reportProgress(true);
    }, Math.min(1_000, heartbeatMs));
    for (let batchStart = start; batchStart < end;) {
      gpuBatchIndex++;
      const batchTrace = traceStart("WebGPU batch host processing");
      const count = Number((end - batchStart) < BigInt(batchSize) ? end - batchStart : BigInt(batchSize));
      const batchStartedAt = performance.now();
      phase = "webgpu-batch";
      const result = await dispatchSearch(batchStart, count);
      if (result.stop) return { [result.stop]: true };
      const searchProfileSample = gpuTimestampSamples.at(-1);
      if (searchProfileSample?.name === "search" && searchProfileSample.batchIndex === gpuBatchIndex) {
        searchProfileSample.outcomes = { pruned: result.counts[0], halted: result.counts[1],
          cycled: result.counts[2], errors: result.counts[3], unresolved: result.pendingCount };
        const tileRounds = Array.from(result.tileMaxFloydRounds ?? []).sort((a, b) => a - b);
        const percentile = p => tileRounds.length === 0 ? 0 : tileRounds[Math.min(tileRounds.length - 1, Math.floor((tileRounds.length - 1) * p))];
        searchProfileSample.floydRounds = { max: tileRounds.at(-1) ?? 0,
          tileMaxP50: percentile(0.5), tileMaxP95: percentile(0.95),
          meanTileMax: tileRounds.length === 0 ? 0 : tileRounds.reduce((sum, value) => sum + value, 0) / tileRounds.length };
      }
      if (result.counts.reduce((sum, outcome) => sum + outcome, 0) !== count)
        throw new Error(`WebGPU tile summary accounted for ${result.counts.reduce((sum, outcome) => sum + outcome, 0)} of ${count} candidates`);
      if (result.counts[4] !== result.pendingCount)
        throw new Error(`WebGPU tile summary reported ${result.counts[4]} unresolved candidates, expected ${result.pendingCount}`);
      if (result.pendingCount !== 0)
        throw new Error(`WebGPU exact Floyd cycle detection left ${result.pendingCount} unresolved candidates`);
      gpuCandidates += count;
      // The tile summaries include exact per-effective-length maxima and the
      // terminal counts. When every retained candidate is strictly below an
      // already-recorded winner (or falls under the established long-program
      // score filter), IDs cannot affect the response, so avoid the full
      // count/scan/scatter/readback sequence for this batch.
      let combined;
      if (canSkipWideGpuCompaction(result.bestByLength, totals.winnersByLength, minimumEffectiveLength)) {
        combined = { terminalCounts: result.counts.slice(0, 4), winners: [] };
      } else {
        const compactedResult = await compactBatch(count, result);
        if (compactedResult.stop) return { [compactedResult.stop]: true };
        const firstRows = splitWideGpuCompactedRows(compactedResult.compacted, compactedResult.outputCount, batchStart);
        if (firstRows.unresolved.length !== result.pendingCount)
          throw new Error(`WebGPU compacted ${firstRows.unresolved.length} of ${result.pendingCount} unresolved candidates`);
        if (firstRows.unresolved.length !== 0)
          throw new Error(`WebGPU exact Floyd cycle detection compacted ${firstRows.unresolved.length} unresolved candidates`);
        combined = combineWideGpuPasses({ first: result, firstRows });
      }
      totals.pruned += BigInt(combined.terminalCounts[0]);
      totals.halted += BigInt(combined.terminalCounts[1]);
      totals.cycled += BigInt(combined.terminalCounts[2]);
      totals.errors += BigInt(combined.terminalCounts[3]);
      for (const item of combined.winners) {
        const { candidateId } = item;
        if (item.effectiveLength !== effectiveLengthForId(candidateId, length))
          throw new Error(`WebGPU compacted effective length ${item.effectiveLength} for candidate ${candidateId}`);
        recordUnitWinner(totals, candidateId, length, BigInt(item.outputScore));
      }
      completedCandidates += BigInt(count);
      batchStart += BigInt(count);
      phase = "webgpu-batch";
      const batchElapsedMs = Math.max(1, performance.now() - batchStartedAt);
      const growthFactor = Math.max(0.5, Math.min(8, targetBatchMs / batchElapsedMs));
      batchSize = Math.max(1024, Math.min(batchLimit, Math.floor(count * growthFactor)));
      reportProgress(performance.now() - lastHeartbeatAt >= heartbeatMs);
      await new Promise(resolve => setTimeout(resolve, 0));
      traceEnd(batchTrace);
    }
    const reason = stopCheck();
    if (reason) return { [reason]: true };
    reportProgress();
    const elapsedSeconds = Math.max((performance.now() - started) / 1000, 0.001);
    const gpuTimestampProfile = await readGpuTimestampProfile();
    return { ...(await makeUnitResponse(assignment, totals, "webgpu")), gpuCandidates, gpuFallbackCandidates,
      gpuFirstPassMs, gpuSecondPassMs, gpuSummaryMs, gpuCompactionMs, wasmFallbackMs,
      gpuTimestampProfile,
      benchmarkElapsedSeconds: elapsedSeconds, benchmarkCandidateCount: Number(total),
      benchmarkCandidatesPerSecond: Math.round(Number(total) / elapsedSeconds) };
  } finally {
    if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
    if (summaryMapped) { try { summaryReadback.unmap(); } catch { /* The device may already be lost. */ } }
    if (compactMapped) { try { compactReadback.unmap(); } catch { /* The device may already be lost. */ } }
    if (scanMapped) { try { scanReadback.unmap(); } catch { /* The device may already be lost. */ } }
    gpuTimestampQuerySet?.destroy(); gpuTimestampResolveBuffer?.destroy(); gpuTimestampReadbackBuffer?.destroy();
    searchUniform?.destroy(); tileUniform?.destroy(); candidateResults?.destroy(); candidateIds?.destroy(); tileSummaries?.destroy();
    summaryReadback?.destroy(); bestScores?.destroy(); scanData?.destroy(); compactRecords?.destroy();
    compactReadback?.destroy(); scanReadback?.destroy();
    device.destroy();
  }
}

async function solveAssignedUnitGpu(assignment, stopCheck, intensity, progressIntervalMs, gpuBatchSize) {
  if (assignment.length === 16) return solveAssignedUnitGpuWide(assignment, stopCheck, intensity,
    progressIntervalMs, gpuBatchSize);
  const length = assignment.length;
  if (!Number.isInteger(length) || length < 1 || length > 8)
    throw new RangeError("assigned-unit WebGPU supports lengths 1 through 8");
  const start = BigInt(assignment.interval.startId);
  const end = BigInt(assignment.interval.endId);
  if (start < 0n || end <= start || end > (1n << BigInt(4 * length))) throw new RangeError("invalid assigned interval");
  if (!self.navigator?.gpu) throw new Error("WebGPU is unavailable in this worker");
  const adapter = await gpuTimeout(self.navigator.gpu.requestAdapter(), "adapter request");
  if (!adapter) throw new Error("No usable WebGPU adapter");
  const device = await gpuTimeout(adapter.requestDevice(), "device request");
  let uniform, output, readback, mapped = false, Module, outPtr;
  try {
    const shaderText = await gpuTimeout(fetch(new URL("./solver.wgsl", import.meta.url)).then(response => {
      if (!response.ok) throw new Error(`could not load solver.wgsl (${response.status})`);
      return response.text();
    }), "shader load");
    const shader = device.createShaderModule({ code: shaderText });
    const info = await gpuTimeout(shader.getCompilationInfo(), "shader compilation");
    const errors = info.messages.filter(message => message.type === "error");
    if (errors.length) throw new Error(`WGSL compilation failed: ${errors.map(error => error.message).join("; ")}`);
    const pipeline = device.createComputePipeline({ layout: "auto", compute: { module: shader, entryPoint: "main" } });
    uniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    output = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: { buffer: output } },
    ] });
    const gpuBudgets = { low: 8, balanced: 64, high: 256 };
    const budget = gpuBudgets[intensity] ?? gpuBudgets.balanced;
    const totals = createUnitTotals();
    let gpuFallbackCandidates = 0;
    const dispatch = async (id, dispatchLength, dispatchBudget) => {
      const before = stopCheck();
      if (before) return { stop: before };
      const { lo, hi } = splitU64(id.toString());
      device.queue.writeBuffer(uniform, 0, new Uint32Array([lo, hi, dispatchLength, dispatchBudget]));
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bind);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, 16);
      device.queue.submit([encoder.finish()]);
      const mappedSuccessfully = await waitForGpuReadback(readback.mapAsync(GPUMapMode.READ).then(() => true));
      if (!mappedSuccessfully) return { stop: "cancelled" };
      mapped = true;
      const [status, steps, outputLo, outputHi] = new Uint32Array(readback.getMappedRange().slice(0));
      readback.unmap();
      mapped = false;
      const after = stopCheck();
      if (after) return { stop: after };
      return { status, steps: BigInt(steps), score: (BigInt(outputHi) << 32n) | BigInt(outputLo) };
    };

    // A fixed known program validates the compiled shader, parameter packing,
    // result layout, and readback path against the exact WASM evaluator.
    const fixtureId = 128n; // length-2 program [OUTPUT, 0], which halts with score 1.
    const fixtureProgram = decodeProgramId(fixtureId.toString(), 2).slice(0, 2);
    Module = await machine();
    outPtr = Module._malloc(24);
    const wasmFixture = await evaluateWasmCandidate(Module, fixtureProgram, outPtr, stopCheck, 50_000);
    if (typeof wasmFixture === "string") return { [wasmFixture]: true };
    if (wasmFixture.status !== 0 || wasmFixture.score !== 1n)
      throw new Error("WASM known-fixture self-test did not halt with score 1");
    const gpuFixture = await dispatch(fixtureId, 2, 256);
    if (gpuFixture.stop) return { [gpuFixture.stop]: true };
    if (gpuFixture.status !== wasmFixture.status || gpuFixture.steps !== wasmFixture.steps || gpuFixture.score !== wasmFixture.score)
      throw new Error("WebGPU known-fixture self-test disagreed with exact WASM; GPU results were discarded");

    for (let id = start; id < end; id++) {
      const reasonBefore = stopCheck();
      if (reasonBefore) return { [reasonBefore]: true };
      const effectiveLength = effectiveLengthForId(id, length);
      const program = decodeProgramId(id.toString(), length).slice(0, effectiveLength);
      if (!program.some(op => op === 8 || op === 11 || op === 12)) {
        totals.pruned++;
      } else {
        const effectiveId = id >> BigInt(4 * (length - effectiveLength));
        const result = await dispatch(effectiveId, effectiveLength, budget);
        if (result.stop) return { [result.stop]: true };
        if (result.status === 2) {
          gpuFallbackCandidates++;
          const exact = await evaluateWasmCandidate(Module, program, outPtr, stopCheck,
            ({ low: 1000, balanced: 10_000, high: 50_000 })[intensity] ?? 10_000);
          if (typeof exact === "string") return { [exact]: true };
          recordUnitCandidate(totals, id, length, exact.status, exact.score);
        } else if (result.status === 0 || result.status === 1) {
          recordUnitCandidate(totals, id, length, result.status, result.score);
        } else {
          throw new Error(`WebGPU returned uncertain candidate status ${result.status}; exact unit recomputation is required`);
        }
      }
      const completed = id - start + 1n;
      if (completed % 10n === 0n || id + 1n === end) {
        self.postMessage({ type: "solve-progress", completed: completed.toString(), total: (end - start).toString(), backend: "webgpu" });
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    const reason = stopCheck();
    if (reason) return { [reason]: true };
    return { ...(await makeUnitResponse(assignment, totals, "webgpu")), gpuFallbackCandidates };
  } finally {
    if (mapped) { try { readback.unmap(); } catch { /* The device may already be lost. */ } }
    if (outPtr !== undefined) Module._free(outPtr);
    uniform?.destroy(); output?.destroy(); readback?.destroy();
    device.destroy();
  }
}

async function solveAssignedUnit(assignment, remainingMs, deadlineEpochMs, backend, intensity, progressIntervalMs,
  gpuBatchSize) {
  const stopCheck = makeUnitStopCheck(remainingMs, deadlineEpochMs);
  const stopReason = () => {
    const reason = stopCheck();
    return reason ? { [reason]: true } : null;
  };
  return evaluateAssignedUnitBackend({ backend,
    gpu: () => solveAssignedUnitGpu(assignment, stopCheck, intensity, progressIntervalMs, gpuBatchSize),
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
    if (data.type === "search") {
      if (!Number.isInteger(data.length) || data.length < 1 || data.length > 8)
        throw new RangeError("search length must be from 1 through 8");
      const chunkSize = Math.max(256, Math.min(1_048_576, data.chunkSize | 0));
      if (data.backend === "cpu") await searchRangeCpu(data.length, chunkSize, {}, data.range ?? null);
      else {
        try { await searchRangeGpu(data.length, data.length > 6 ? 1_048_576 : Math.min(chunkSize, 8192), data.diagnostics === true); }
        catch (error) {
          if (data.backend === "webgpu") throw error;
          await searchRangeCpu(data.length, chunkSize, { gpuFallbackReason: error.message });
        }
      }
      return;
    }
    if (data.type === "solve-unit") {
      const result = await solveAssignedUnit(data.assignment, data.remainingMs, data.deadlineEpochMs,
        data.backend ?? "auto", data.intensity ?? "balanced", data.progressIntervalMs, data.gpuBatchSize);
      if (result.cancelled)
        self.postMessage({ type: "solve-cancelled", poolProtocolVersion: data.poolProtocolVersion, chunkId: data.chunkId });
      else if (result.expired) self.postMessage({ type: "solve-time-expired", poolProtocolVersion: data.poolProtocolVersion, chunkId: data.chunkId });
      else self.postMessage({ type: "solve-result", poolProtocolVersion: data.poolProtocolVersion, chunkId: data.chunkId, ...result });
      return;
    }
    let gpu = null;
    if (data.backend !== "cpu") {
      try { gpu = await tryGpu(data.id, data.length, data.gpuBudget ?? 256); }
      catch (error) { gpu = { available: false, reason: error.message }; }
    }
    if (gpu?.available && gpu.status !== 2 && gpu.status !== 3) {
      self.postMessage({ type: "result", backend: "webgpu", ...gpu });
      return;
    }
    const cpu = await runCpu(data.id, data.length, data.cpuBudget ?? 10_000);
    if (!cpu.cancelled) self.postMessage({ type: "result", backend: "wasm", gpu, ...cpu });
  } catch (error) {
    self.postMessage({ type: "error", message: error?.stack || String(error) });
  } finally {
    traceEnd(taskTrace);
    tracePerformanceEnabled = false;
  }
};
