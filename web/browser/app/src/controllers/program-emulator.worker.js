import createMachine from "../../../wasm/machine.js";
import { createInstructionRunner } from "./machine-calls.js";
import { createEmulation } from "./program-emulator.js";

let emulation;

self.onmessage = async ({ data }) => {
  try {
    if (data?.type === "load") emulation = createMachine().then(Module => createEmulation(data.memory, createInstructionRunner(Module)));
    else if (data?.type === "advance" && emulation) self.postMessage({ rows: (await emulation).advance(data.count) });
  } catch (error) { self.postMessage({ error: error instanceof Error ? error.message : "Execution failed" }); }
};
