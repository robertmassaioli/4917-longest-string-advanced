import assert from "node:assert/strict";
import test from "node:test";
import { readSavedRunConfiguration, saveRunConfiguration, RUN_CONFIGURATION_STORAGE_KEY } from "./run-configuration-storage.js";

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), values };
}

test("reads the existing local configuration key and ignores invalid storage values", () => {
  const storage = memoryStorage({ [RUN_CONFIGURATION_STORAGE_KEY]: JSON.stringify({ mode: "count", count: "10" }) });
  assert.deepEqual(readSavedRunConfiguration(storage), { mode: "count", count: "10" });
  storage.setItem(RUN_CONFIGURATION_STORAGE_KEY, "{");
  assert.equal(readSavedRunConfiguration(storage), null);
  storage.setItem(RUN_CONFIGURATION_STORAGE_KEY, "[]");
  assert.equal(readSavedRunConfiguration(storage), null);
});

test("writes settings without dropping the saved speed-test recommendation", () => {
  const storage = memoryStorage({ [RUN_CONFIGURATION_STORAGE_KEY]: JSON.stringify({ recommendedBackend: "gpu", backend: "auto" }) });
  const saved = saveRunConfiguration({ mode: "duration", durationValue: "10" }, storage);
  assert.deepEqual(saved, { mode: "duration", durationValue: "10", recommendedBackend: "gpu" });
  assert.deepEqual(readSavedRunConfiguration(storage), saved);
});

test("storage failures do not prevent the current page from using its settings", () => {
  const storage = { getItem() { throw new Error("disabled"); }, setItem() { throw new Error("disabled"); } };
  assert.equal(readSavedRunConfiguration(storage), null);
  assert.equal(saveRunConfiguration({ mode: "manual" }, storage), null);
});
