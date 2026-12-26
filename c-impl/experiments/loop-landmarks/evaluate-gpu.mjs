// Times loop-detection variants on the real GPU and compares every candidate's result
// with the current shader. Usage: PLAYWRIGHT=/path/to/@playwright/test/index.mjs
//   node evaluate-gpu.mjs BATCHES REPEATS SEED [name filter] [seven-digit prefix]
// With a prefix, the batches are random ones from that assigned range.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { gpuVariants } from "./gpu-variants.mjs";
import { acquireGpuLock } from "../../../web/browser/scripts/gpu-lock-runner.js";

const { chromium } = await import(process.env.PLAYWRIGHT ?? "@playwright/test");
const [batches, repeats, seed, filter, prefix] = process.argv.slice(2);
const source = await readFile(fileURLToPath(new URL("../../../web/browser/solver-search-wide-tiled.wgsl", import.meta.url)), "utf8");
let variants = Object.entries(gpuVariants(source));
if (filter) variants = variants.filter(([name], index) => index === 0 || new RegExp(filter).test(name));
const server = createServer((_, response) => response.end("<!doctype html>")).listen(0, "127.0.0.1");
await new Promise(resolve => server.once("listening", resolve));
const lock = await acquireGpuLock();
const browser = await chromium.launch({ headless: true, args: ["--enable-unsafe-webgpu", "--use-angle=metal"] });
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const rows = await page.evaluate(async ({ variants, batches, repeats, seed, prefix }) => {
    const COUNT = 1 << 20, TILES = COUNT / 256;
    const device = await (await navigator.gpu.requestAdapter({ powerPreference: "high-performance" })).requestDevice();
    const buffer = (size, usage) => device.createBuffer({ size, usage });
    const U = GPUBufferUsage;
    const results = buffer(COUNT * 4, U.STORAGE | U.COPY_SRC), tiles = buffer(TILES * 84, U.STORAGE | U.COPY_SRC);
    const ids = buffer(8, U.STORAGE), read = buffer(COUNT * 4 + TILES * 84, U.COPY_DST | U.MAP_READ);
    let state = BigInt(seed);
    const random = () => { // splitmix64
      state = BigInt.asUintN(64, state + 0x9e3779b97f4a7c15n);
      let z = state;
      z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
      z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn);
      return z ^ (z >> 31n);
    };
    const params = Array.from({ length: batches }, () => {
      const id = random() & ~0xfffffn;
      const start = prefix ? BigInt(`0x${prefix}`) << 36n | id & 0xfffffffffn : id;
      const uniform = buffer(32, U.UNIFORM | U.COPY_DST);
      device.queue.writeBuffer(uniform, 0, new Uint32Array([Number(start & 0xffffffffn), Number(start >> 32n), COUNT, 16, 0, 0, 0, 0]));
      return uniform;
    });
    const built = [];
    for (const [name, code] of variants) {
      const module = device.createShaderModule({ code });
      const errors = (await module.getCompilationInfo()).messages.filter(m => m.type === "error");
      if (errors.length) throw new Error(`${name}: ${errors[0].message} line ${errors[0].lineNum}`);
      const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "search" } });
      const binds = params.map(uniform => device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries:
        [uniform, results, tiles, ids].map((b, binding) => ({ binding, resource: { buffer: b } })) }));
      built.push({ name, pipeline, binds, times: [], wrong: 0 });
    }
    const dispatch = (variant, batch, copy) => {
      const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
      pass.setPipeline(variant.pipeline);
      pass.setBindGroup(0, variant.binds[batch]);
      pass.dispatchWorkgroups(TILES);
      pass.end();
      if (copy) {
        encoder.copyBufferToBuffer(results, 0, read, 0, COUNT * 4);
        encoder.copyBufferToBuffer(tiles, 0, read, COUNT * 4, TILES * 84);
      }
      device.queue.submit([encoder.finish()]);
    };
    for (let batch = 0; batch < batches; batch++) {
      let expected;
      for (const variant of built) {
        dispatch(variant, batch, true);
        await read.mapAsync(GPUMapMode.READ);
        const actual = new BigUint64Array(read.getMappedRange()).slice();
        read.unmap();
        if (!expected) expected = actual;
        else if (actual.some((word, i) => word !== expected[i])) variant.wrong++;
      }
    }
    for (let repeat = 0; repeat < repeats; repeat++) for (const variant of built) {
      const start = performance.now();
      for (let batch = 0; batch < batches; batch++) dispatch(variant, batch, false);
      await device.queue.onSubmittedWorkDone();
      variant.times.push(performance.now() - start);
    }
    return built.map(({ name, times, wrong }) => ({ name, times, wrong }));
  }, { variants, batches: Number(batches), repeats: Number(repeats), seed: Number(seed), prefix });
  const median = values => [...values].sort((a, b) => a - b)[values.length >> 1];
  for (const { name, times, wrong } of rows) {
    const gains = times.map((time, i) => rows[0].times[i] / time);
    const rate = Number(batches) * 2 ** 20 / median(times) / 1000;
    console.log(`${name.padEnd(24)} ${rate.toFixed(0).padStart(5)}M/s  ${median(gains).toFixed(2)}x (${Math.min(...gains).toFixed(2)}-${Math.max(...gains).toFixed(2)})  batches that differ ${wrong}/${batches}`);
  }
} finally {
  await browser.close();
  await lock.release();
  server.close();
}
