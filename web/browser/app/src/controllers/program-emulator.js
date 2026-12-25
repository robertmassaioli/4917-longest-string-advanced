export const EMULATOR_STEP_LIMIT = 100_000;
export const DEBUG_HISTORY_KEY = "p18-debugged-programs-v1";
const hex = "0123456789ABCDEF";

export function parseProgram(text) {
  if (typeof text !== "string") return { error: "Enter 1–16 hexadecimal nibbles (0–F), with optional spaces." };
  let nibbles;
  if (text.includes(",")) {
    const tokens = text.split(",").map(token => token.trim());
    if (tokens.some(token => !token)) return { error: "Enter comma-separated nibble values from 0 to 15 (0–F)." };
    const values = tokens.map(token => {
      if (/^[0-9]$/.test(token)) return Number(token);
      if (/^(?:1[0-5])$/.test(token)) return Number(token);
      if (/^[a-f]$/i.test(token)) return hex.indexOf(token.toUpperCase());
      return -1;
    });
    if (values.some(value => value < 0)) return { error: "Each comma-separated value must be a nibble from 0 to 15 (0–F)." };
    nibbles = values.map(value => hex[value]).join("");
  } else {
    if (!/^[\da-fA-F ]+$/.test(text)) return { error: "Enter 1–16 hexadecimal nibbles (0–F), with optional spaces, or comma-separated values from 0 to 15." };
    nibbles = text.replaceAll(" ", "").toUpperCase();
  }
  if (!nibbles.length || nibbles.length > 16) return { error: "Enter between 1 and 16 hexadecimal nibbles." };
  return { nibbles, length: nibbles.length, memory: [...nibbles].map(c => hex.indexOf(c)).concat(Array(16 - nibbles.length).fill(0)) };
}

export function initialSnapshot(memory) { return { pc: 0, r0: 0, r1: 0, outputCount: 0, memory: [...memory], status: "running", step: 0 }; }
const names = ["HALT", "ADD R0, R1", "SUB R0, R1", "INC R0", "INC R1", "DEC R0", "DEC R1", "NOP", "OUTPUT", "LOAD R0, [addr]", "LOAD R1, [addr]", "STORE R0, [addr]", "STORE R1, [addr]", "JMP [addr]", "JZ [addr]", "JNZ [addr]"];

/** Execute one instruction with the C++ machine and describe it for the trace. */
export function executeStep(before, runInstruction) {
  const result = runInstruction(before);
  const opcode = before.memory[before.pc];
  const changedMemory = result.memory.some((value, index) => value !== before.memory[index]);
  const after = {
    pc: result.pc, r0: result.r0, r1: result.r1, outputCount: before.outputCount + result.outputCharacters,
    // Long traces hold many snapshots, so unchanged memory is shared between them.
    memory: changedMemory ? result.memory : before.memory,
    step: before.step + 1, status: result.halted ? "halted" : "running",
  };
  return { after, address: before.pc, opcode, operand: opcode >= 8 ? before.memory[(before.pc + 1) & 15] : null, emitted: result.emitted, mnemonic: names[opcode] };
}

const sameMachineState = (a, b) => a.pc === b.pc && a.r0 === b.r0 && a.r1 === b.r1 && a.memory.every((value, index) => value === b.memory[index]);

/**
 * Run a program in batches until it halts or repeats a machine state. The
 * tortoise takes one step for every two of the hare; when they match, the
 * program is in a cycle.
 */
export function createEmulation(memory, runInstruction) {
  let hare = initialSnapshot(memory);
  let tortoise = hare;
  return {
    advance(count) {
      const rows = [];
      while (rows.length < count && hare.status === "running") {
        const row = executeStep(hare, runInstruction);
        rows.push(row);
        hare = row.after;
        if (hare.step % 2 !== 0) continue;
        tortoise = executeStep(tortoise, runInstruction).after;
        if (hare.status === "running" && sameMachineState(tortoise, hare)) {
          hare = { ...hare, status: "cycled" };
          row.after = hare;
        }
      }
      return rows;
    },
  };
}

export function readDebugHistory(storage) {
  try { storage ??= globalThis.localStorage; const data = JSON.parse(storage?.getItem(DEBUG_HISTORY_KEY) ?? "[]"); return Array.isArray(data) ? data.filter(x => x?.version === 1 && Number.isInteger(x.length) && x.length === x.nibbles?.length && parseProgram(x.nibbles)?.nibbles === x.nibbles && Number.isFinite(x.lastDebugged)).slice(0, 100) : []; } catch { return []; }
}
export function saveDebugHistory(nibbles, source = null, storage, now = Date.now()) {
  try { storage ??= globalThis.localStorage; const records = readDebugHistory(storage).filter(x => x.nibbles !== nibbles); records.unshift({ version: 1, length: nibbles.length, nibbles, lastDebugged: now, ...(source ? { source } : {}) }); storage.setItem(DEBUG_HISTORY_KEY, JSON.stringify(records.slice(0, 100))); return true; } catch { return false; }
}
