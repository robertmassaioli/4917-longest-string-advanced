const HEX = "0123456789ABCDEF";
export const TERMINATION_NAMES = ["halted", "step limit", "cycle", "error"];

export function buildGeneralization({ memory, length, accessMask, outcome }) {
  if (!Array.isArray(memory) || memory.length !== 16) throw new TypeError("memory must contain 16 nibbles");
  if (!Number.isInteger(length) || length < 1 || length > 16) throw new RangeError("invalid declared length");
  if (!Number.isInteger(accessMask) || accessMask < 0 || accessMask > 0xffff) throw new RangeError("invalid access mask");
  if (!Number.isInteger(outcome.outputOperandMask) || outcome.outputOperandMask < 0 || outcome.outputOperandMask > 0xffff)
    throw new RangeError("invalid output-operand mask");
  const canGeneralize = outcome.termination !== "error" && outcome.termination !== "step limit";
  let wildcardCount = 0;
  let rangeCount = 0;
  let familyCardinality = 1n;
  const cells = memory.map((value, index) => {
    if (index >= length) return { index, value: 0, kind: "padding", accessed: Boolean(accessMask & (1 << index)) };
    const accessed = Boolean(accessMask & (1 << index));
    if (canGeneralize && !accessed) {
      wildcardCount += 1;
      familyCardinality *= 16n;
      return { index, value, kind: "wildcard", accessed: false };
    }
    if (canGeneralize && outcome.termination === "halted" &&
        (outcome.outputOperandMask & (1 << index)) !== 0) {
      const range = value < 10 ? { label: "0–9", size: 10n } : { label: "A–F", size: 6n };
      rangeCount += 1;
      familyCardinality *= range.size;
      return { index, value, kind: "range", accessed: true, range: range.label };
    }
    return { index, value, kind: "fixed", accessed };
  });
  const familySize = canGeneralize ? familyCardinality : null;
  const variants = [];
  if (canGeneralize) {
    for (const cell of cells) {
      if (!(["wildcard", "range"].includes(cell.kind)) || variants.length >= 3) continue;
      const variant = [...memory];
      if (cell.kind === "range") variant[cell.index] = cell.value < 10 ? (cell.value + 1) % 10 : 10 + ((cell.value - 9) % 6);
      else variant[cell.index] = (variant[cell.index] + 1 + cell.index) & 15;
      variants.push({ memory: variant, changedCell: cell.index });
    }
    if (wildcardCount + rangeCount > 1) {
      const variant = [...memory];
      const changedCells = cells.filter(cell => cell.kind === "wildcard" || cell.kind === "range").slice(0, 2);
      for (const cell of changedCells) variant[cell.index] = cell.kind === "range"
        ? cell.value < 10 ? (cell.value + 1) % 10 : 10 + ((cell.value - 9) % 6)
        : (cell.value + 7) & 15;
      if (changedCells.length > 1) variants.push({ memory: variant, changedCell: changedCells.map(cell => cell.index) });
    }
  }
  return { cells, wildcardCount, rangeCount, familySize: familySize?.toString() ?? null, variants, canGeneralize };
}

export function patternText(cells) {
  return cells.map(cell => cell.kind === "wildcard" ? "*" : cell.kind === "range" ? `[${cell.range}]` : HEX[cell.value]).join(" ");
}

export function u64Words(decimal) {
  const id = BigInt(decimal);
  return { low: Number(id & 0xffff_ffffn), high: Number((id >> 32n) & 0xffff_ffffn) };
}
