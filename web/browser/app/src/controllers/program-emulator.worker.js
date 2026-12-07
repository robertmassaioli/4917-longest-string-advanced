import { executeStep } from "./program-emulator.js";

self.onmessage = event => {
  const { type, id, current } = event.data ?? {};
  if (type !== "step" || !current) return;
  try { self.postMessage({ id, ...executeStep(current) }); }
  catch (error) { self.postMessage({ id, error: error instanceof Error ? error.message : "Execution failed" }); }
};
