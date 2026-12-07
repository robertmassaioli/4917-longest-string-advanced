import createMachine from "../../../wasm/machine.js";

const TERMINATION = ["halted", "step-limit", "cycle", "error"];
let machinePromise;
const machine = () => machinePromise ??= createMachine();

function evaluate(Module, length, id) {
  const value = BigInt(id);
  const outputPtr = Module._malloc(44);
  if (!outputPtr) throw new Error("WASM could not allocate the generalization result buffer.");
  try {
    if (!Module._i4917_evaluate_candidate_with_accesses(
      length, Number(value & 0xffff_ffffn), Number((value >> 32n) & 0xffff_ffffn), outputPtr,
    )) throw new Error("The canonical evaluator rejected this candidate ID or declared length.");
    const heap = Module.HEAPU8;
    if (!(heap instanceof Uint8Array) || outputPtr + 44 > heap.byteLength)
      throw new Error("The evaluator returned an invalid generalization result buffer.");
    const resultView = new DataView(heap.buffer, heap.byteOffset + outputPtr, 44);
    const words = Array.from({ length: 11 }, (_, index) => resultView.getUint32(index * 4, true));
    if (words[0] !== 1 || words[1] > 3) throw new Error("The evaluator returned an unsupported generalization ABI result.");
    return {
      termination: TERMINATION[words[1]],
      steps: (BigInt(words[3]) << 32n | BigInt(words[2])).toString(),
      outputCharacters: (BigInt(words[5]) << 32n | BigInt(words[4])).toString(),
      accessMask: words[6] & 0xffff,
      finalState: { r0: words[7], r1: words[8], pc: words[9] },
      outputOperandMask: words[10] & 0xffff,
    };
  } finally { Module._free(outputPtr); }
}

self.onmessage = async ({ data }) => {
  if (!new Set(["generalize", "spot-check"]).has(data?.type)) return;
  const { jobId, length, id, variants = [] } = data;
  try {
    const Module = await machine();
    if (data.type === "spot-check") {
      const checkedVariants = variants.map(variant => ({
        changedCell: variant.changedCell,
        result: evaluate(Module, length, variant.id),
      }));
      self.postMessage({ type: "spot-check", jobId, checkedVariants });
      return;
    }
    const representative = evaluate(Module, length, id);
    self.postMessage({ type: "representative", jobId, representative });
  } catch (error) {
    self.postMessage({ type: "error", jobId, message: error instanceof Error ? error.message : "Generalization failed." });
  }
};
