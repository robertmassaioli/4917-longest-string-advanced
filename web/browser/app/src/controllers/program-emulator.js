export const EMULATOR_MAX_STEPS = 100_000;
export const EMULATOR_TRACE_LIMIT = 10_000;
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
export function executeStep(before) {
  const mem = [...before.memory], pc = before.pc, opcode = mem[pc], operandAddress = (pc + 1) & 15, operand = opcode >= 8 ? mem[operandAddress] : null;
  let nextPc = (pc + 1) & 15, r0 = before.r0, r1 = before.r1, outputCount = before.outputCount, emitted = null;
  switch (opcode) {
    case 0: break;
    case 1: r0 = (r0 + r1) & 15; break; case 2: r0 = (r0 - r1) & 15; break;
    case 3: r0 = (r0 + 1) & 15; break; case 4: r1 = (r1 + 1) & 15; break;
    case 5: r0 = (r0 - 1) & 15; break; case 6: r1 = (r1 - 1) & 15; break; case 7: break;
    case 8: emitted = operand; outputCount += operand < 10 ? 1 : 2; nextPc = (pc + 2) & 15; break;
    case 9: r0 = mem[operand]; nextPc = (pc + 2) & 15; break; case 10: r1 = mem[operand]; nextPc = (pc + 2) & 15; break;
    case 11: mem[operand] = r0; nextPc = (pc + 2) & 15; break; case 12: mem[operand] = r1; nextPc = (pc + 2) & 15; break;
    case 13: nextPc = operand; break; case 14: nextPc = r0 === 0 ? operand : (pc + 2) & 15; break; case 15: nextPc = r0 !== 0 ? operand : (pc + 2) & 15; break;
  }
  const halted = opcode === 0;
  const after = { pc: nextPc, r0, r1, outputCount, memory: mem, step: before.step + 1, status: halted ? "halted" : "running" };
  const row = { before, after, address: pc, opcode, operand, emitted, mnemonic: names[opcode], changedMemory: mem.some((v, i) => v !== before.memory[i]) };
  return { after, row };
}

export function readDebugHistory(storage) {
  try { storage ??= globalThis.localStorage; const data = JSON.parse(storage?.getItem(DEBUG_HISTORY_KEY) ?? "[]"); return Array.isArray(data) ? data.filter(x => x?.version === 1 && Number.isInteger(x.length) && x.length === x.nibbles?.length && parseProgram(x.nibbles)?.nibbles === x.nibbles && Number.isFinite(x.lastDebugged)).slice(0, 100) : []; } catch { return []; }
}
export function saveDebugHistory(nibbles, source = null, storage, now = Date.now()) {
  try { storage ??= globalThis.localStorage; const records = readDebugHistory(storage).filter(x => x.nibbles !== nibbles); records.unshift({ version: 1, length: nibbles.length, nibbles, lastDebugged: now, ...(source ? { source } : {}) }); storage.setItem(DEBUG_HISTORY_KEY, JSON.stringify(records.slice(0, 100))); return true; } catch { return false; }
}
