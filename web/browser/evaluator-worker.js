import createMachine from "./wasm/machine.js";
import { decodeProgramId, splitU64 } from "./candidate-range.js";
import { COMPLETION_BATCH_SIZE, COMPLETION_MAX_OUTSTANDING, WasmCompletionPool,
  mergeWasmCompletion } from "./wasm-completion-pool.js";
import { hashUnitResult } from "./canonical-result.js";

let machinePromise;
let cancelled = false;
const cancelWaiters = new Set();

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

async function searchRangeCpu(length, chunkSize, extra = {}) {
  if (length > 6) throw new RangeError("WASM CPU range search supports lengths 1 through 6; use WebGPU for lengths 7 or 8");
  const Module = await machine();
  const domain = 1 << (4 * length);
  const firstNonzero = 1 << (4 * (length - 1));
  const total = domain - firstNonzero;
  const outputPtr = Module._malloc(40);
  const totals = { processed: 0, staticallyPruned: 0, halted: 0, cycled: 0, errors: 0,
    best: 1n, winners: 0, firstWinner: null };
  const started = performance.now();
  try {
    for (let start = firstNonzero; start < domain;) {
      if (cancelled) return;
      const count = Math.min(chunkSize, domain - start);
      if (!Module._i4917_search_range(length, start, count, outputPtr))
        throw new Error("WASM search rejected the candidate range");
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
      start += count;
      if (totals.processed % (chunkSize * 8) < count || start === domain) {
        const seconds = Math.max((performance.now() - started) / 1000, 0.001);
        self.postMessage({ type: "search-progress", processed: totals.processed,
          total, rate: Math.round(totals.processed / seconds) });
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const seconds = (performance.now() - started) / 1000;
    self.postMessage({ type: "search-result", result: {
      schema: "4917-browser-search-v1",
      backend: "wasm-cpu-packed-aggregate",
      ...extra,
      length,
      searchSpaceSize: String(domain),
      candidateIdsVisited: totals.processed,
      candidateIdsPerSecond: Math.round(totals.processed / seconds),
      elapsedSeconds: Number(seconds.toFixed(6)),
      candidateIdsEvaluated: totals.processed - totals.staticallyPruned,
      candidateEvaluationsPerSecond: Math.round((totals.processed - totals.staticallyPruned) / seconds),
      staticallyPruned: totals.staticallyPruned,
      skippedZeroLeadingIds: firstNonzero,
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

async function solveAssignedUnit(assignment, remainingMs = null, deadlineEpochMs = null) {
  const length = assignment.length;
  if (!Number.isInteger(length) || length < 1 || length > 16) throw new RangeError("assignment length must be 1 through 16");
  const start = BigInt(assignment.interval.startId);
  const end = BigInt(assignment.interval.endId);
  if (start < 0n || end <= start || end > (1n << BigInt(4 * length))) throw new RangeError("invalid assigned interval");
  const monotonicDeadline = Number.isFinite(remainingMs) ? performance.now() + Math.max(0, remainingMs) : Infinity;
  const expired = () => performance.now() >= monotonicDeadline ||
    (Number.isFinite(deadlineEpochMs) && Date.now() >= deadlineEpochMs);
  const Module = await machine();
  if (expired()) return "expired";
  const outPtr = Module._malloc(24);
  const totals = { halted: 0n, cycled: 0n, pruned: 0n, errors: 0n, best: null, winners: [] };
  try {
    let id = start;
    while (id < end) {
      if (cancelled) return false;
      if (expired()) return "expired";
      const program = decodeProgramId(id.toString(), length).slice(0, length);
      if (!program.some(op => op === 8 || op === 11 || op === 12)) {
        totals.pruned++;
      } else {
        const programPtr = Module._malloc(program.length);
        Module.HEAPU8.set(program, programPtr);
        const handle = Module._i4917_resume_create(programPtr, length);
        Module._free(programPtr);
        if (!handle) throw new Error(`WASM evaluator rejected candidate ${id}`);
        let status = 2;
        try {
          while (status === 2) {
            if (cancelled) return false;
            if (expired()) return "expired";
            Module._i4917_resume_advance_flat(handle, 10_000, outPtr);
            status = new Uint32Array(Module.HEAPU8.buffer, outPtr, 6)[0];
            if (status === 2) await new Promise(resolve => setTimeout(resolve, 0));
          }
          const values = new Uint32Array(Module.HEAPU8.buffer, outPtr, 6);
          const score = (BigInt(values[4]) << 32n) | BigInt(values[3]);
          if (status === 0) {
            totals.halted++;
            if (totals.best === null || score > totals.best) { totals.best = score; totals.winners = [{ id: id.toString(), score: score.toString() }]; }
            else if (score === totals.best) totals.winners.push({ id: id.toString(), score: score.toString() });
          } else if (status === 1) totals.cycled++;
          else totals.errors++;
        } finally { Module._i4917_resume_destroy(handle); }
      }
      id++;
      if ((id - start) % 10n === 0n || id === end) {
        self.postMessage({ type: "solve-progress", completed: (id - start).toString(), total: (end - start).toString() });
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    if (cancelled) return false;
    const result = {
      protocolVersion: assignment.protocolVersion, kind: "unit-result",
      jobId: assignment.jobId, campaignId: assignment.campaignId, runId: assignment.runId,
      length, interval: assignment.interval, leaseGeneration: assignment.lease.generation,
      evaluator: assignment.evaluator,
      outcomes: { halted: totals.halted.toString(), cycled: totals.cycled.toString(), pruned: totals.pruned.toString(), errors: totals.errors.toString() },
      bestScore: totals.best === null ? null : totals.best.toString(), winners: totals.winners,
    };
    self.postMessage({ type: "solve-result", result, contentHash: await hashUnitResult(result) });
    return true;
  } finally { Module._free(outPtr); }
}

self.onmessage = async ({ data }) => {
  if (data.type === "cancel") {
    cancelled = true;
    for (const resolve of cancelWaiters) resolve();
    return;
  }
  cancelled = false;
  try {
    if (data.type === "search") {
      if (!Number.isInteger(data.length) || data.length < 1 || data.length > 8)
        throw new RangeError("search length must be from 1 through 8");
      const chunkSize = Math.max(256, Math.min(1_048_576, data.chunkSize | 0));
      if (data.backend === "cpu") await searchRangeCpu(data.length, chunkSize);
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
      const result = await solveAssignedUnit(data.assignment, data.remainingMs, data.deadlineEpochMs);
      if (result === false)
        self.postMessage({ type: "solve-cancelled" });
      else if (result === "expired") self.postMessage({ type: "solve-time-expired" });
      return;
    }
    let gpu = null;
    if (data.backend !== "cpu") {
      try { gpu = await tryGpu(data.id, data.length, data.gpuBudget); }
      catch (error) { gpu = { available: false, reason: error.message }; }
    }
    if (gpu?.available && gpu.status !== 2 && gpu.status !== 3) {
      self.postMessage({ type: "result", backend: "webgpu", ...gpu });
      return;
    }
    const cpu = await runCpu(data.id, data.length, data.cpuBudget);
    if (!cpu.cancelled) self.postMessage({ type: "result", backend: "wasm", gpu, ...cpu });
  } catch (error) {
    self.postMessage({ type: "error", message: error?.stack || String(error) });
  }
};
