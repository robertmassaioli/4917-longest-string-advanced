// Compares volunteers' WebGPU search with and without the neighbour search, through the
// real worker, at random places the server could hand out. Checks every total and winner.
//   node experiments/neighbour-search/evaluate.mjs [--set=final] [--blocks=128] [--repeats=1] [--places=64]
// PLAYWRIGHT may name another copy of @playwright/test/index.mjs. The score is the ratio
// of total time. Rejected shader variants and the first evaluator are at commit 1564eb1.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { acquireGpuLock } from "../../scripts/gpu-lock-runner.js";

const { chromium } = await import(process.env.PLAYWRIGHT ?? "@playwright/test");
const option = (name, fallback) => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const blocks = Number(option("blocks", 128)), repeats = Number(option("repeats", 1));
// --start=ID measures one place instead of a set.
// --target=MS changes how long the neighbour search lets each GPU job run.
const target = option("target") === undefined ? undefined : Number(option("target"));
// --range=PREFIX times one complete range with the neighbour search, or with --older the
// older one, and prints its answer.
const range = option("range");
const starts = option("start") ? option("start").split(",") : JSON.parse(await readFile(new URL("places.json", import.meta.url)))[option("set", "final")].slice(0, Number(option("places", 1000)));
const browserRoot = new URL("../../", import.meta.url), types = { js: "text/javascript", wasm: "application/wasm" };
const server = createServer(async (request, response) => {
  const path = request.url.split("?")[0].slice(1);
  response.setHeader("content-type", types[path.split(".").at(-1)] ?? "text/html");
  try { response.end(path === "blank" ? "<!doctype html>" : await readFile(new URL(path, browserRoot))); }
  catch { response.statusCode = 404; response.end(); }
}).listen(0, "127.0.0.1");
await new Promise(resolve => server.once("listening", resolve));
const lock = await acquireGpuLock();
const browser = await chromium.launch({ headless: true, args: ["--enable-unsafe-webgpu", "--use-angle=metal"] });
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/blank`);
  const run = (start, searchNeighbours, size = blocks) => page.evaluate(({ start, end, gpuOptions }) => new Promise((resolve, reject) => {
    const worker = new Worker("/evaluator-worker.js", { type: "module" }), began = performance.now();
    worker.onerror = event => reject(new Error(event.message));
    let last = 0, longest = 0;
    worker.onmessage = ({ data }) => {
      if (data.type === "error") reject(new Error(data.message));
      if (data.type === "solve-progress") { if (last) longest = Math.max(longest, performance.now() - last); last = performance.now(); }
      if (data.type === "solve-result") { worker.terminate(); resolve({ ms: performance.now() - began, longest,
        problem: data.gpuNeighbourProblem, tree: data.gpuNeighbourCandidates, listed: data.gpuWinnerGroups, listMs: data.gpuWinnerListMs,
        answer: JSON.stringify([data.result.outcomes, data.result.winnersByLength]) }); }
    };
    worker.postMessage({ type: "solve-unit", backend: "gpu", intensity: "high", remainingMs: null, deadlineEpochMs: null, gpuOptions,
      assignment: { protocolVersion: 3, kind: "assigned-interval", jobId: "x", campaignId: "x", runId: "x", length: 16,
        interval: { startId: start, endId: end }, lease: { generation: "1" }, evaluator: { semanticsRevision: "4917-machine-v1", buildId: "x" } } });
  }), { start, end: (BigInt(start) + BigInt(size) * (1n << 20n)).toString(), gpuOptions: { searchNeighbours, neighbourJobTargetMs: target } });
  if (range) {
    const { answer, ...rest } = await run((BigInt(`0x${range}`) << 36n).toString(), !process.argv.includes("--older"), 65536);
    console.log(JSON.stringify(rest), answer.slice(0, 1500));
  } else {
  const rows = starts.map(start => ({ start, before: 0, after: 0 }));
  let wrong = 0, longest = 0, tree = 0, listed = 0, listMs = 0;
  const problems = new Set();
  for (let r = 0; r < repeats; r++) for (const [i, row] of rows.entries()) {
    const order = (i + r) % 2 ? [true, false] : [false, true], got = {};
    for (const neighbours of order) got[neighbours] = await run(row.start, neighbours);
    row.before += got.false.ms / repeats; row.after += got.true.ms / repeats;
    if (got.false.answer !== got.true.answer) { wrong++; console.log(`DIFFERENT at ${row.start}\n  ${got.false.answer.slice(0, 300)}\n  ${got.true.answer.slice(0, 300)}`); }
    if (got.true.problem) problems.add(got.true.problem);
    longest = Math.max(longest, got.true.longest); tree += got.true.tree; listed += got.true.listed; listMs += got.true.listMs;
    row.list = got.true.listMs;
  }
  const sum = key => rows.reduce((total, row) => total + row[key], 0), programs = blocks * 2 ** 20 * rows.length;
  const gains = rows.map(row => row.before / row.after).sort((a, b) => a - b);
  console.log(`${rows.length} places of ${blocks} blocks: ${(programs / sum("before") / 1000).toFixed(0)}M/s before, ${(programs / sum("after") / 1000).toFixed(0)}M/s after, ${(sum("before") / sum("after")).toFixed(2)}x`);
  console.log(`places ${gains[0].toFixed(2)}-${gains.at(-1).toFixed(2)}x, median ${gains[gains.length >> 1].toFixed(2)}x; ${(100 * tree / programs / repeats).toFixed(1)}% searched as a tree, ${(listed / rows.length / repeats).toFixed(1)} groups a place run again for winners, taking ${(listMs / rows.length / repeats).toFixed(0)} of ${(sum("after") / rows.length).toFixed(0)} ms; longest gap between updates ${longest.toFixed(0)} ms; ${wrong} different`);
  for (const row of [...rows].sort((a, b) => b.before - a.before).slice(0, 5)) console.log(`  ${row.start}  ${row.before.toFixed(0)} ms -> ${row.after.toFixed(0)} ms, ${row.list.toFixed(0)} ms of it listing winners`);
  for (const problem of problems) console.log("PROBLEM", problem);
  }
} finally { await browser.close(); server.close(); await lock.release(); }
