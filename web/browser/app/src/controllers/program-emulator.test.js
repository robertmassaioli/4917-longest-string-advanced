import test from "node:test";
import assert from "node:assert/strict";
import { executeStep, initialSnapshot, parseProgram, readDebugHistory, saveDebugHistory } from "./program-emulator.js";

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

test("canonical step semantics include two digit output, jump and self modifying memory", () => {
  let s = initialSnapshot(parseProgram("8F 30").memory);
  let step = executeStep(s);
  assert.equal(step.after.pc, 2); assert.equal(step.after.outputCount, 2); assert.equal(step.row.emitted, 15);
  s = initialSnapshot(parseProgram("D3").memory);
  step = executeStep(s); assert.equal(step.after.pc, 3);
  s = initialSnapshot(parseProgram("B2").memory); s.r0 = 9;
  step = executeStep(s); assert.equal(step.after.memory[2], 9); assert.equal(step.row.changedMemory, true);
});

test("branches, wrapped operands, all emitted values and terminal cases are represented in snapshots", () => {
  let s = initialSnapshot(parseProgram("8A").memory);
  let r = executeStep(s); assert.equal(r.after.pc, 2); assert.equal(r.after.outputCount, 2); assert.equal(r.row.emitted, 10);
  s = initialSnapshot(parseProgram("E3 00 00 00").memory); s.r0 = 0;
  r = executeStep(s); assert.equal(r.after.pc, 3); // JZ taken
  s = initialSnapshot(parseProgram("E3 00 00 00").memory); s.r0 = 1;
  r = executeStep(s); assert.equal(r.after.pc, 2); // JZ not taken
  s = initialSnapshot(parseProgram("D0").memory); r = executeStep(s); assert.equal(r.after.pc, 0);
  assert.equal(executeStep(r.after).after.status, "running"); // repeated machine state is detected by controller
  s = initialSnapshot(parseProgram("0").memory); r = executeStep(s); assert.equal(r.after.status, "halted");
  const bytes = Array.from({length: 16}, (_, i) => i);
  const allValues = initialSnapshot(bytes);
  for (let value=0;value<16;value++) {
    const before = { ...allValues, pc: (value * 2) & 15, memory: [...allValues.memory] };
    before.memory[before.pc] = 8; before.memory[(before.pc + 1) & 15] = value;
    const output = executeStep(before);
    assert.equal(output.row.emitted, value);
    assert.equal(output.after.outputCount, value < 10 ? 1 : 2);
  }
});

test("debug history deduplicates, updates recency and caps at 100", () => {
  const data = new Map(); const storage = { getItem: k => data.get(k) ?? null, setItem: (k,v) => data.set(k,v) };
  for (let i=0;i<102;i++) saveDebugHistory(i.toString(16).toUpperCase().padStart(2,"0"), null, storage, i);
  assert.equal(readDebugHistory(storage).length, 100);
  saveDebugHistory("00", null, storage, 200);
  assert.equal(readDebugHistory(storage)[0].nibbles,"00");
  assert.equal(readDebugHistory(storage).filter(x=>x.nibbles==="00").length,1);
});
