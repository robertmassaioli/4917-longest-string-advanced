import { parentPort, workerData } from "node:worker_threads";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

interface CandidateScreeningWasm {
  HEAPU8: Uint8Array;
  _malloc(bytes: number): number;
  _free(pointer: number): void;
  _i4917_evaluate_candidate_with_accesses(length: number, low: number, high: number, output: number): boolean;
}

type Factory = (options: { wasmBinary: Uint8Array }) => Promise<CandidateScreeningWasm>;
const paths = workerData as { modulePath: string; binaryPath: string };
const modulePromise = (async () => {
  const generated = await import(pathToFileURL(paths.modulePath).href) as { default?: Factory };
  if (typeof generated.default !== "function") throw new TypeError("Node WASM module has no factory export");
  return generated.default({ wasmBinary: new Uint8Array(await readFile(paths.binaryPath)) });
})();

parentPort?.on("message", async (message: { id: string; length: number; requestId: string }) => {
  try {
    const Module = await modulePromise;
    const candidateId = BigInt(message.id);
    const outputPointer = Module._malloc(44);
    if (!outputPointer) throw new Error("WASM could not allocate screening output");
    try {
      const ok = Module._i4917_evaluate_candidate_with_accesses(message.length,
        Number(candidateId & 0xffff_ffffn), Number((candidateId >> 32n) & 0xffff_ffffn), outputPointer);
      if (!ok || outputPointer + 44 > Module.HEAPU8.byteLength) throw new Error("WASM rejected the screening representative");
      const view = new DataView(Module.HEAPU8.buffer, Module.HEAPU8.byteOffset + outputPointer, 44);
      const words = Array.from({ length: 11 }, (_, index) => view.getUint32(index * 4, true));
      if (words[0] !== 1 || words[1] > 3) throw new Error("WASM returned an invalid generalization result");
      const termination = words[1] === 0 ? "halted" : words[1] === 1 ? "cycle" : "error";
      parentPort?.postMessage({ requestId: message.requestId, termination,
        steps: ((BigInt(words[3]!) << 32n) | BigInt(words[2]!)).toString(),
        outputCharacters: ((BigInt(words[5]!) << 32n) | BigInt(words[4]!)).toString(),
        accessMask: words[6]! & 0xffff, outputOperandMask: words[10]! & 0xffff });
    } finally { Module._free(outputPointer); }
  } catch (error) {
    parentPort?.postMessage({ requestId: message.requestId, error: error instanceof Error ? error.message : String(error) });
  }
});
