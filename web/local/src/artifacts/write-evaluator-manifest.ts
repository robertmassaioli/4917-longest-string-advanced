import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface EvaluatorManifestOptions {
  staticDirectory: string;
  nativeWorkerPath: string;
  outputPath: string;
  campaignId?: string;
  length?: number;
  campaigns?: Array<{ campaignId: string; length: number }>;
  semanticsRevision?: string;
  buildId?: string;
}

async function digest(path: string): Promise<{ sha256: string; bytes: number }> {
  const bytes = await readFile(path);
  return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength };
}

/** Write a manifest that binds evaluator identity to the exact native and browser/Node WASM files. */
export async function writeEvaluatorManifest(options: EvaluatorManifestOptions): Promise<void> {
  const wasmModule = "wasm/machine.js";
  const wasmBinary = "wasm/machine.wasm";
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  const nodeWasmModule = resolve(projectRoot, "web/local/wasm/machine.js");
  const nodeWasmBinary = resolve(projectRoot, "web/local/wasm/machine.wasm");
  const manifest = {
    version: 2,
    campaignId: options.campaignId ?? "longest-program-search-v1",
    length: options.length ?? 16,
    ...(options.campaigns ? { campaigns: options.campaigns } : {}),
    semanticsRevision: options.semanticsRevision ?? "canonical-4917-v1",
    buildId: options.buildId ?? "browser-wasm-length16-v1",
    wasmModule,
    wasmBinary,
    artifacts: {
      nativeWorker: await digest(options.nativeWorkerPath),
      wasmModule: await digest(resolve(options.staticDirectory, wasmModule)),
      wasmBinary: await digest(resolve(options.staticDirectory, wasmBinary)),
      nodeWasmModule: await digest(nodeWasmModule),
      nodeWasmBinary: await digest(nodeWasmBinary),
    },
  };
  await mkdir(dirname(options.outputPath), { recursive: true });
  const temporary = `${options.outputPath}.tmp-${process.pid}`;
  await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await chmod(temporary, 0o600);
  const { rename } = await import("node:fs/promises");
  await rename(temporary, options.outputPath);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  const nativeWorkerPath = resolve(root, process.env.P18_REPLAY_EXECUTABLE ?? "build/native-proposal18/4917-replay-worker");
  const staticDirectory = resolve(root, process.env.P18_STATIC_DIRECTORY ?? "web/browser/dist");
  const outputPath = resolve(root, process.env.P18_EVALUATOR_MANIFEST ?? "build/native-proposal18/evaluator-manifest.json");
  await writeEvaluatorManifest({ staticDirectory, nativeWorkerPath, outputPath,
    campaignId: "longest-program-search-v1", length: 16 });
  process.stdout.write(`Wrote evaluator manifest: ${outputPath}\n`);
}
