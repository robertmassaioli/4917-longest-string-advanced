import createMachine from "./wasm/machine.js";
import { decodeProgramId, splitU64 } from "./candidate-range.js";

let machinePromise;
let cancelled = false;

async function machine() {
  machinePromise ??= createMachine();
  return machinePromise;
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
  return { available: true, status, steps, outputCharacters: ((BigInt(outputHi) << 32n) | BigInt(outputLo)).toString() };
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
