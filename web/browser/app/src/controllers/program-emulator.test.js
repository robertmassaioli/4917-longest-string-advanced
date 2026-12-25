import test from "node:test";
import assert from "node:assert/strict";
import { parseProgram, readDebugHistory, saveDebugHistory } from "./program-emulator.js";

test("program input normalizes hex and rejects invalid or out of range input", () => {
  assert.equal(parseProgram("a 8 f").nibbles, "A8F");
  assert.equal(parseProgram("A8F").length, 3);
  assert.equal(parseProgram("A8F").memory.length, 16);
  const decimalCsv = parseProgram("1, 8, 10, 14, 4, 2, 4, 15");
  assert.equal(decimalCsv.nibbles, "18AE424F");
  assert.deepEqual(decimalCsv.memory.slice(0, 8), [1, 8, 10, 14, 4, 2, 4, 15]);
  assert.equal(parseProgram("1, 8, A, E, 4, 2, 4, F").nibbles, "18AE424F");
  assert.ok(parseProgram("1,,10").error);
  assert.ok(parseProgram("1, 16").error);
  assert.ok(parseProgram("1, 1.0").error);
  assert.ok(parseProgram("").error);
  assert.ok(parseProgram("GG").error);
  assert.ok(parseProgram("12345678901234567").error);
});

test("debug history deduplicates, updates recency and caps at 100", () => {
  const data = new Map(); const storage = { getItem: k => data.get(k) ?? null, setItem: (k,v) => data.set(k,v) };
  for (let i=0;i<102;i++) saveDebugHistory(i.toString(16).toUpperCase().padStart(2,"0"), null, storage, i);
  assert.equal(readDebugHistory(storage).length, 100);
  saveDebugHistory("00", null, storage, 200);
  assert.equal(readDebugHistory(storage)[0].nibbles,"00");
  assert.equal(readDebugHistory(storage).filter(x=>x.nibbles==="00").length,1);
});
