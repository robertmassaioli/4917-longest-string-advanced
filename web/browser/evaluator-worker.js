import createMachine from "./wasm/machine.js";
import { decodeProgramId, splitU64 } from "./candidate-range.js";

let machinePromise;
let cancelled = false;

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

async function searchRangeGpu(length, chunkSize) {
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
  const uniform = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const started = performance.now();
  try {
    for (let start = firstNonzero; start < domain;) {
      if (cancelled) return;
      const count = Number((domain - start) < BigInt(chunkSize) ? domain - start : BigInt(chunkSize));
      const startId = Number(start);
      const groups = Math.ceil(count / 64);
      const summaryWords = 4 + groups * 8;
      const pendingBase = summaryWords;
      const outputBytes = (summaryWords + count) * 4;
      const output = device.createBuffer({ size: outputBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
      const readback = device.createBuffer({ size: outputBytes,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(uniform, 0, new Uint32Array([startId, count, length, 256]));
      const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: uniform } }, { binding: 1, resource: { buffer: output } },
      ] });
      const encoder = device.createCommandEncoder();
      encoder.clearBuffer(output, 0, 4);
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline); pass.setBindGroup(0, bind);
      pass.dispatchWorkgroups(groups); pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, outputBytes);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const data = new Uint32Array(readback.getMappedRange().slice(0));
      readback.unmap();
      const summary = data.subarray(0, summaryWords);
      const pendingCount = summary[0];
      const pending = data.subarray(pendingBase, pendingBase + pendingCount);
      for (let group = 0; group < groups; ++group) {
        const offset = 4 + group * 8;
        const [pruned, halted, cycled, errors, bestLo, bestHi, winners, firstWinner] = summary.subarray(offset, offset + 8);
        totals.staticallyPruned += pruned;
        totals.halted += halted;
        totals.cycled += cycled;
        totals.errors += errors;
        if (winners) mergeWinnerSummary(totals, bestLo, bestHi, winners, firstWinner);
      }
      output.destroy(); readback.destroy();
      totals.gpuCandidates += count - pendingCount;
      // The shader resolves every candidate within 256 instructions. Longer
      // candidates use exact WASM completion; lengths 7 and 8 use one batched
      // call for the compact set of pending candidate IDs.
      if (pending.length) {
        if (length <= 6) {
          const Module = await machine();
          const outPtr = Module._malloc(40);
          try {
            for (const id of pending) {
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
          const Module = await machine();
          const candidateIds = Uint32Array.from(pending);
          const idsPtr = Module._malloc(candidateIds.byteLength);
          const outPtr = Module._malloc(40);
          try {
            Module.HEAPU8.set(new Uint8Array(candidateIds.buffer), idsPtr);
            if (!Module._i4917_search_ids(length, idsPtr, pending.length, outPtr))
              throw new Error("WASM batch fallback rejected candidate IDs");
            const values = new Uint32Array(Module.HEAPU8.buffer, outPtr, 10).slice();
            totals.staticallyPruned += values[1];
            totals.halted += values[2];
            totals.cycled += values[3];
            totals.errors += values[4];
            mergeWinnerSummary(totals, values[5], values[6], values[7], values[8]);
            totals.gpuFallbackCandidates += pending.length;
          } finally {
            Module._free(idsPtr);
            Module._free(outPtr);
          }
        }
      }
      totals.processed += count;
      start += BigInt(count);
      if (totals.processed % (chunkSize * 8) < count || start === domain) {
        const seconds = Math.max((performance.now() - started) / 1000, 0.001);
        self.postMessage({ type: "search-progress", processed: totals.processed, total,
          rate: Math.round(totals.processed / seconds) });
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const seconds = (performance.now() - started) / 1000;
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
  } finally { uniform.destroy(); device.destroy(); }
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

self.onmessage = async ({ data }) => {
  if (data.type === "cancel") { cancelled = true; return; }
  cancelled = false;
  try {
    if (data.type === "search") {
      if (!Number.isInteger(data.length) || data.length < 1 || data.length > 8)
        throw new RangeError("search length must be from 1 through 8");
      const chunkSize = Math.max(256, Math.min(1_048_576, data.chunkSize | 0));
      if (data.backend === "cpu") await searchRangeCpu(data.length, chunkSize);
      else {
        try { await searchRangeGpu(data.length, data.length > 6 ? 1_048_576 : Math.min(chunkSize, 8192)); }
        catch (error) {
          if (data.backend === "webgpu") throw error;
          await searchRangeCpu(data.length, chunkSize, { gpuFallbackReason: error.message });
        }
      }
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
