// Fixed evaluator for the neighbour search campaign.
//   PLAYWRIGHT=/path/to/@playwright/test/index.mjs node evaluate.mjs [--set=campaign|confirm] [--places=32] [--blocks=32]
//     [--repeats=3] [--variants=name,name]
// Times the current shader and each variant in turn at the same places, and compares
// every total and best score. The score is the ratio of total time over all places.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { variants } from "./variants.mjs";
import { acquireGpuLock } from "../../scripts/gpu-lock-runner.js";

const { chromium } = await import(process.env.PLAYWRIGHT ?? "@playwright/test");
const option = (name, fallback) => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const here = new URL(".", import.meta.url), browserRoot = new URL("../../", here);
const starts = JSON.parse(await readFile(new URL("places.json", here)))[option("set", "campaign")].slice(0, Number(option("places", 32)));
const wanted = option("variants", "")?.split(",").filter(Boolean);
const chosen = Object.entries(variants).filter(([name]) => !wanted.length || wanted.includes(name));
const server = createServer(async (request, response) => {
  const path = request.url.split("?")[0].slice(1);
  if (path === "blank") { response.setHeader("content-type", "text/html"); return response.end("<!doctype html>"); }
  try {
    const body = await readFile(new URL(path, browserRoot));
    response.setHeader("content-type", /\.m?js$/.test(path) ? "text/javascript" : "text/plain");
    response.end(body);
  } catch { response.statusCode = 404; response.end(); }
}).listen(0, "127.0.0.1");
await new Promise(resolve => server.once("listening", resolve));
const lock = await acquireGpuLock();
const browser = await chromium.launch({ headless: true, args: ["--enable-unsafe-webgpu", "--use-angle=metal"] });
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/blank`);
  const { flat, rows, notes } = await page.evaluate(async ({ starts, blocks, repeats, chosen }) => {
    const { createTreeSearch, createFlatSearch, BLOCK } = await import("/experiments/neighbour-search/tree-search.js");
    const { mergeWideGpuTileSummaries } = await import("/wide-gpu-reduction.js");
    const text = path => fetch(path).then(r => r.text());
    const device = await (await navigator.gpu.requestAdapter()).requestDevice(), notes = [];
    device.addEventListener("uncapturederror", e => { if (notes.length < 5) notes.push(e.error.message); });
    device.lost.then(l => notes.push(`device lost: ${l.message}`));
    const add = (total, part) => { part.outcomes.forEach((n, i) => total.outcomes[i] += n); part.best.forEach((n, i) => total.best[i] = Math.max(total.best[i], n)); };
    const empty = () => ({ outcomes: [0, 0, 0, 0], best: Array(16).fill(0) });
    const flatSearch = await createFlatSearch(device, await text("/solver-search-wide-tiled.wgsl"), mergeWideGpuTileSummaries);
    // A variant may replace pieces of the shader; each piece must occur exactly once.
    const edited = (code, edits = []) => edits.reduce((c, [from, to]) => {
      if (c.split(from).length !== 2) throw new Error(`edit does not match once: ${from.slice(0, 60)}`);
      return c.split(from).join(to);
    }, code);
    const rows = [];
    for (const [name, v] of chosen) rows.push({ name, times: [], wrong: 0, splits: 0, longest: 0, items: 0, waves: 0, forks: 0, pending: 0, groupSize: (v.options?.blocksPerGroup ?? 1),
      groups: v.options?.groups ?? 16, search: await createTreeSearch(device, edited(await text("/experiments/neighbour-search/tree.wgsl"), v.edits), v.options) });
    const flat = starts.map(() => []);
    for (let r = 0; r < repeats; r++) for (let p = 0; p < starts.length; p++) {
      const start = BigInt(starts[p]);
      let t = performance.now();
      const truth = empty();
      for (let b = 0; b < blocks; b++) add(truth, await flatSearch(start + BigInt(b) * BLOCK));
      flat[p].push(performance.now() - t);
      for (const row of r % 2 ? [...rows].reverse() : rows) {
        const total = empty(), per = row.groupSize * row.groups;
        t = performance.now();
        for (let b = 0; b < blocks; b += per)
          for (const g of await row.search(start + BigInt(b) * BLOCK, Math.min(row.groups, Math.ceil((blocks - b) / row.groupSize)))) {
            add(total, g); row.items += g.items; for (const k of ["waves", "forks", "pending"]) row[k] = Math.max(row[k], g[k]);
            row.splits += g.splits; row.longest = Math.max(row.longest, g.ms);
          }
        (row.times[p] ??= []).push(performance.now() - t);
        if (JSON.stringify(total) !== JSON.stringify(truth)) { row.wrong++; if (notes.length < 5) notes.push(`${row.name} at ${start}: ${JSON.stringify(total)} should be ${JSON.stringify(truth)}`); }
      }
    }
    return { flat, notes, rows: rows.map(({ search, ...row }) => row) };
  }, { starts, blocks: Number(option("blocks", 32)), repeats: Number(option("repeats", 3)), chosen });
  const median = a => [...a].sort((x, y) => x - y)[a.length >> 1], sum = a => a.reduce((x, y) => x + y, 0);
  const programs = Number(option("blocks", 32)) * 2 ** 20 * starts.length, base = flat.map(median);
  console.log(`today: ${(programs / sum(base) / 1000).toFixed(0)}M/s over ${starts.length} places`);
  for (const row of rows) {
    const mine = row.times.map(median), gains = base.map((b, i) => b / mine[i]).sort((x, y) => x - y);
    const perRepeat = flat[0].map((_, r) => sum(flat.map(f => f[r])) / sum(row.times.map(f => f[r])));
    console.log(`${row.name.padEnd(28)} ${(programs / sum(mine) / 1000).toFixed(0).padStart(5)}M/s  ${(sum(base) / sum(mine)).toFixed(2)}x  repeats ${perRepeat.map(x => x.toFixed(2)).join(" ")}  places ${gains[0].toFixed(2)}-${gains.at(-1).toFixed(2)}x, median ${median(gains).toFixed(2)}x  items ${(row.items / programs / flat[0].length).toFixed(3)}  waves ${row.waves}  queues ${(row.forks / 1024).toFixed(0)}K/${(row.pending / 1024).toFixed(0)}K  wrong ${row.wrong}  splits ${row.splits}  longest submission ${row.longest.toFixed(0)} ms`);
  }
  if (option("detail", "")) base.map((b, i) => [b, i]).sort((x, y) => y[0] - x[0]).slice(0, Number(option("detail"))).forEach(([b, i]) =>
    console.log(`  ${starts[i]}  today ${b.toFixed(0)} ms  ${rows.map(row => `${row.name} ${median(row.times[i]).toFixed(0)} ms (${(b / median(row.times[i])).toFixed(2)}x)`).join("  ")}`));
  for (const note of notes) console.log("NOTE", note.slice(0, 700));
} finally { await browser.close(); server.close(); await lock.release(); }
