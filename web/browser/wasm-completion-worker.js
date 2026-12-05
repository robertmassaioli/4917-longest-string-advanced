import createMachine from "./wasm/machine.js";

let machinePromise;
function machine() {
  machinePromise ??= createMachine();
  return machinePromise;
}

self.onmessage = async ({ data }) => {
  if (data.type !== "complete-ids") return;
  const { jobId, length, ids } = data;
  let Module;
  let idsPtr = 0;
  let outputPtr = 0;
  try {
    if (![7, 8].includes(length)) throw new RangeError("batched completion worker supports lengths 7 and 8");
    if (!(ids instanceof Uint32Array) || ids.length === 0 || ids.length > 16_384)
      throw new RangeError("completion batch must contain 1 through 16384 unsigned candidate IDs");
    Module = await machine();
    idsPtr = Module._malloc(ids.byteLength);
    outputPtr = Module._malloc(40);
    Module.HEAPU8.set(new Uint8Array(ids.buffer, ids.byteOffset, ids.byteLength), idsPtr);
    const started = performance.now();
    if (!Module._i4917_search_ids(length, idsPtr, ids.length, outputPtr))
      throw new Error("WASM batch fallback rejected candidate IDs");
    const elapsedMs = performance.now() - started;
    const values = Array.from(new Uint32Array(Module.HEAPU8.buffer, outputPtr, 10));
    self.postMessage({ jobId, values, elapsedMs });
  } catch (error) {
    self.postMessage({ jobId, error: error?.stack || String(error) });
  } finally {
    if (idsPtr) Module?._free(idsPtr);
    if (outputPtr) Module?._free(outputPtr);
  }
};
