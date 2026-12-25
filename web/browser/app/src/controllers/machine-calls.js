// Calls into the C++ machine compiled to WASM. Each function takes the loaded
// module, so the same code runs in browser workers and in Node tests.
const TERMINATION = ["halted", "step-limit", "cycle", "error"];

function withBuffer(Module, bytes, use) {
  const pointer = Module._malloc(bytes);
  if (!pointer) throw new Error("WASM could not allocate a result buffer.");
  try { return use(pointer); } finally { Module._free(pointer); }
}

function readWords(Module, pointer, count) {
  const heap = Module.HEAPU8;
  if (!(heap instanceof Uint8Array) || pointer + count * 4 > heap.byteLength)
    throw new Error("The evaluator returned an invalid result buffer.");
  const view = new DataView(heap.buffer, heap.byteOffset + pointer, count * 4);
  return Array.from({ length: count }, (_, index) => view.getUint32(index * 4, true));
}

const idWords = id => {
  const value = BigInt(id);
  return [Number(value & 0xffff_ffffn), Number((value >> 32n) & 0xffff_ffffn)];
};

export function evaluateCandidate(Module, length, id) {
  return withBuffer(Module, 44, pointer => {
    if (!Module._i4917_evaluate_candidate_with_accesses(length, ...idWords(id), pointer))
      throw new Error("The canonical evaluator rejected this candidate ID or declared length.");
    const words = readWords(Module, pointer, 11);
    if (words[0] !== 1 || words[1] > 3) throw new Error("The evaluator returned an unsupported generalization ABI result.");
    return {
      termination: TERMINATION[words[1]],
      steps: (BigInt(words[3]) << 32n | BigInt(words[2])).toString(),
      outputCharacters: (BigInt(words[5]) << 32n | BigInt(words[4])).toString(),
      accessMask: words[6] & 0xffff,
      finalState: { r0: words[7], r1: words[8], pc: words[9] },
    };
  });
}

/** For each of the 16 cells, a bit mask of the values it can start with without changing the outcome. */
export function candidateCellChoices(Module, length, id) {
  return withBuffer(Module, 64, pointer => {
    if (!Module._i4917_candidate_cell_choices(length, ...idWords(id), pointer))
      throw new Error("The canonical evaluator rejected this candidate ID or declared length.");
    return readWords(Module, pointer, 16);
  });
}

/** Return a function that executes one instruction. It keeps one buffer for the module's lifetime. */
export function createInstructionRunner(Module) {
  const statePointer = Module._malloc(23);
  if (!statePointer) throw new Error("WASM could not allocate the machine state.");
  const resultPointer = statePointer + 19;
  return ({ memory, r0, r1, pc }) => {
    Module.HEAPU8.set([...memory, r0, r1, pc], statePointer);
    if (!Module._i4917_step_flat(statePointer, resultPointer)) throw new Error("The machine rejected this state.");
    const heap = Module.HEAPU8; // memory growth can replace the view
    const [emitted, value, outputCharacters, halted] = heap.subarray(resultPointer, resultPointer + 4);
    return {
      memory: Array.from(heap.subarray(statePointer, statePointer + 16)),
      r0: heap[statePointer + 16], r1: heap[statePointer + 17], pc: heap[statePointer + 18],
      emitted: emitted ? value : null, outputCharacters, halted: halted === 1,
    };
  };
}
