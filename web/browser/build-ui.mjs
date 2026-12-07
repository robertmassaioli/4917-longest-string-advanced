import { access, cp, copyFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const browserRoot = resolve(fileURLToPath(new URL(".", import.meta.url)));
const dist = resolve(browserRoot, "dist");
await mkdir(dist, { recursive: true });
for (const asset of ["candidate-range.js", "canonical-result.js", "local-time-resolver.js", "solve-config.js", "run-schedule.js", "upload-queue.js",
  "lease-renewal-controller.js", "assigned-unit-backend.js", "cpu-worker-pool.js", "evaluator-worker.js", "wasm-completion-pool.js",
  "wasm-completion-worker.js", "solver.wgsl", "solver-search.wgsl", "ui.js"]) {
  await copyFile(resolve(browserRoot, asset), resolve(dist, asset));
}
try { await access(resolve(browserRoot, "wasm")); await cp(resolve(browserRoot, "wasm"), resolve(dist, "wasm"), { recursive: true }); }
catch { /* Storybook and the UI build do not require the separately built WASM runtime. */ }
await copyFile(resolve(dist, "index.html"), resolve(dist, "volunteer.html"));
