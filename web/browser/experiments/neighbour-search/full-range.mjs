// Searches one complete range (seven-digit prefix) with the tree search. When a group of
// blocks could change the winner list, the product's own worker searches that group again
// for the winning programs. Prints the time, totals and winners.
//   PLAYWRIGHT=/path/to/@playwright/test/index.mjs node full-range.mjs ac4dfb4 [groups] [range|group]
// With a number of groups of 2^24 programs, searches only those, and compares every total
// and winner with the product's own search. The last option picks what the shortest
// possible program length is worked out from.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { acquireGpuLock } from "../../scripts/gpu-lock-runner.js";
const { chromium } = await import(process.env.PLAYWRIGHT ?? "@playwright/test");
const prefix = process.argv[2], limit = Number(process.argv[3] ?? 0), lengths = process.argv[4] ?? "group", browserRoot = new URL("../../", import.meta.url);
const types = { js: "text/javascript", mjs: "text/javascript", wasm: "application/wasm", html: "text/html" };
const server = createServer(async (request, response) => {
  const path = request.url.split("?")[0].slice(1);
  if (path === "blank") { response.setHeader("content-type", "text/html"); return response.end("<!doctype html>"); }
  try {
    const body = await readFile(new URL(path, browserRoot));
    response.setHeader("content-type", types[path.split(".").at(-1)] ?? "text/plain");
    response.end(body);
  } catch { response.statusCode = 404; response.end(); }
}).listen(0, "127.0.0.1");
await new Promise(resolve => server.once("listening", resolve));
const lock = await acquireGpuLock();
const browser = await chromium.launch({ headless: true, args: ["--enable-unsafe-webgpu", "--use-angle=metal"] });
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/blank`);
  console.log(JSON.stringify(await page.evaluate(async ({ prefix, limit, lengths }) => {
    const { createTreeSearch } = await import("/experiments/neighbour-search/tree-search.js");
    const { canSkipWideGpuCompaction, minimumWideGpuEffectiveLength } = await import("/wide-gpu-reduction.js");
    const start = BigInt(`0x${prefix}`) << 36n, GROUP = 1n << 24n, end = start + (limit ? BigInt(limit) * GROUP : 1n << 36n), PER = 2;
    const began = performance.now();
    const device = await (await navigator.gpu.requestAdapter()).requestDevice();
    const search = await createTreeSearch(device, await (await fetch("/experiments/neighbour-search/tree.wgsl")).text(),
      { blocksPerGroup: 16, groups: PER, forkCapacity: 1 << 20, pendingCapacity: 3 << 20 });
    const again = (from, size = GROUP) => new Promise((resolve, reject) => {
      const worker = new Worker("/evaluator-worker.js", { type: "module" });
      worker.onerror = e => reject(Error(e.message));
      worker.onmessage = ({ data }) => {
        if (data.type === "error") reject(Error(data.message));
        if (data.type === "solve-result") { worker.terminate(); resolve(data); }
      };
      worker.postMessage({ type: "solve-unit", backend: "gpu", intensity: "high", remainingMs: null, deadlineEpochMs: null,
        assignment: { protocolVersion: 3, kind: "assigned-interval", jobId: "x", campaignId: "x", runId: "x", length: 16,
          interval: { startId: from.toString(), endId: (from + size).toString() }, lease: { generation: "1" },
          evaluator: { semanticsRevision: "4917-machine-v1", buildId: "x" } } });
    });
    const outcomes = [0n, 0n, 0n, 0n], best = Array(16).fill(0), winners = {}, wholeRange = minimumWideGpuEffectiveLength(start, end);
    let reruns = 0, rerunMs = 0, splits = 0, slowest = 0;
    for (let at = start; at < end; at += GROUP * BigInt(PER)) {
      const t = performance.now(), groups = await search(at, PER);
      slowest = Math.max(slowest, performance.now() - t);
      for (const [i, group] of groups.entries()) {
        splits += group.splits;
        group.outcomes.forEach((n, k) => { outcomes[k] += BigInt(n); });
        group.best.forEach((n, k) => { best[k] = Math.max(best[k], n); });
        const from = at + GROUP * BigInt(i);
        const minimum = lengths === "range" ? wholeRange : minimumWideGpuEffectiveLength(from, from + GROUP);
        if (canSkipWideGpuCompaction(group.best, winners, minimum)) continue;
        const t = performance.now(), result = await again(from);
        rerunMs += performance.now() - t; reruns++;
        const found = result.winnersByLength ?? result.outcomes?.winnersByLength ?? result.result?.winnersByLength;
        for (const [length, bucket] of Object.entries(found)) {
          const mine = winners[length];
          if (bucket.bestScore === null) continue;
          if (!mine || BigInt(bucket.bestScore) > BigInt(mine.bestScore)) winners[length] = structuredClone(bucket);
          else if (BigInt(bucket.bestScore) === BigInt(mine.bestScore)) {
            mine.tiedPrograms = String(BigInt(mine.tiedPrograms ?? mine.winners.length) + BigInt(bucket.tiedPrograms ?? bucket.winners.length));
            mine.winners = [...mine.winners, ...bucket.winners].slice(0, 1000);
          }
        }
      }
    }
    const seconds = (performance.now() - began) / 1000;
    let today;
    if (limit) {
      const t = performance.now(), { result } = await again(start, end - start);
      const plain = w => JSON.stringify(Object.entries(w).filter(([, b]) => b.bestScore !== null).map(([k, b]) =>
        [k, b.bestScore, b.tiedPrograms ?? String(b.winners.length), b.winners.map(x => x.id)]).sort());
      today = { seconds: (performance.now() - t) / 1000, sameWinners: plain(result.winnersByLength) === plain(winners),
        result: { ...result, winnersByLength: undefined } };
      for (const bucket of Object.values(winners)) bucket.winners = bucket.winners.slice(0, 2);
    }
    return { prefix, lengths, today, seconds, outcomes: outcomes.map(String), best, winners, reruns, rerunMs, splits, slowestSubmissionMs: slowest };
  }, { prefix, limit, lengths })));
} finally { await browser.close(); server.close(); await lock.release(); }
