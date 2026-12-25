import createMachine from "../../../wasm/machine.js";
import { candidateCellChoices, evaluateCandidate } from "./machine-calls.js";

let machinePromise;
const machine = () => machinePromise ??= createMachine();

self.onmessage = async ({ data }) => {
  if (!new Set(["generalize", "spot-check"]).has(data?.type)) return;
  const { jobId, length, id, variants = [] } = data;
  try {
    const Module = await machine();
    if (data.type === "spot-check") {
      const checkedVariants = variants.map(variant => ({
        changedCell: variant.changedCell,
        result: evaluateCandidate(Module, length, variant.id),
      }));
      self.postMessage({ type: "spot-check", jobId, checkedVariants });
      return;
    }
    const representative = {
      ...evaluateCandidate(Module, length, id),
      cellChoices: candidateCellChoices(Module, length, id),
    };
    self.postMessage({ type: "representative", jobId, representative });
  } catch (error) {
    self.postMessage({ type: "error", jobId, message: error instanceof Error ? error.message : "Generalization failed." });
  }
};
