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

/** Write a manifest that binds evaluator identity to the exact native and WASM files. */
export async function writeEvaluatorManifest(options: EvaluatorManifestOptions): Promise<void> {
  const wasmModule = "wasm/machine.js";
  const wasmBinary = "wasm/machine.wasm";
  const manifest = {
    version: 1,
    campaignId: options.campaignId ?? "demo-length-2",
    length: options.length ?? 2,
    ...(options.campaigns ? { campaigns: options.campaigns } : {}),
    semanticsRevision: options.semanticsRevision ?? "canonical-4917-v1",
    buildId: options.buildId ?? "browser-wasm-demo-v1",
    wasmModule,
    wasmBinary,
    artifacts: {
      nativeWorker: await digest(options.nativeWorkerPath),
      wasmModule: await digest(resolve(options.staticDirectory, wasmModule)),
      wasmBinary: await digest(resolve(options.staticDirectory, wasmBinary)),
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
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const nativeWorkerPath = resolve(root, process.env.P18_REPLAY_EXECUTABLE ?? "build/native-proposal18/4917-replay-worker");
  const staticDirectory = resolve(root, process.env.P18_STATIC_DIRECTORY ?? "web/browser/dist");
  const outputPath = resolve(root, process.env.P18_EVALUATOR_MANIFEST ?? "build/native-proposal18/evaluator-manifest.json");
  // Keep the original length-2 campaign first so existing browser storage and
  // the default selection retain their established behavior.
  const campaigns = [2, 1, 3, 4, 5, 6].map(length => ({
    campaignId: `demo-length-${length}`,
    length,
  }));
  await writeEvaluatorManifest({ staticDirectory, nativeWorkerPath, outputPath, campaigns });
  process.stdout.write(`Wrote evaluator manifest: ${outputPath}\n`);
}
