import { access, cp, copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const browserRoot = resolve(fileURLToPath(new URL(".", import.meta.url)));
const dist = resolve(browserRoot, "dist");
await build({
  entryPoints: [resolve(browserRoot, "protobuf-api.js")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  outfile: resolve(dist, "protobuf-api.js"),
});
await mkdir(dist, { recursive: true });
for (const asset of ["candidate-range.js", "candidate-batch-planner.js", "canonical-result.js", "local-time-resolver.js", "solve-config.js", "run-configuration.js", "run-configuration-storage.js", "run-api.js", "run-schedule.js", "upload-queue.js",
  "assigned-unit-backend.js", "cpu-worker-pool.js", "evaluator-worker.js", "prefix-replay-pool.js", "prefix-replay-worker.js", "wasm-completion-pool.js",
  "wasm-completion-worker.js", "wide-gpu-reduction.js", "assigned-cpu-progress.js", "solver.wgsl", "solver-search.wgsl", "solver-search-wide.wgsl", "solver-search-wide-tiled.wgsl"]) {
  await copyFile(resolve(browserRoot, asset), resolve(dist, asset));
}
try { await access(resolve(browserRoot, "wasm")); await cp(resolve(browserRoot, "wasm"), resolve(dist, "wasm"), { recursive: true }); }
catch { /* Storybook and the UI build do not require the separately built WASM runtime. */ }
await copyFile(resolve(dist, "index.html"), resolve(dist, "volunteer.html"));
