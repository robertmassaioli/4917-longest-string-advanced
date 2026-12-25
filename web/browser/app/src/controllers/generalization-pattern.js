const HEX = "0123456789ABCDEF";
const ALL_VALUES = 0xffff;
const ONE_CHARACTER = 0x03ff;
const TWO_CHARACTERS = 0xfc00;

const valuesIn = mask => Array.from({ length: 16 }, (_, value) => value).filter(value => mask & (1 << value));

/** Write a value set compactly: runs of three or more become a range, as in "1–7" or "4,6,7". */
export function choiceLabel(mask) {
  const runs = [];
  for (const value of valuesIn(mask)) {
    const run = runs.at(-1);
    if (run && run.at(-1) === value - 1) run.push(value);
    else runs.push([value]);
  }
  return runs.map(run => run.length > 2 ? `${HEX[run[0]]}–${HEX[run.at(-1)]}` : run.map(value => HEX[value]).join(",")).join(",");
}

function cellKind(mask) {
  if (mask === ALL_VALUES) return "wildcard";
  if (mask === ONE_CHARACTER || mask === TWO_CHARACTERS) return "range";
  return valuesIn(mask).length > 1 ? "operation" : "fixed";
}

export function buildGeneralization({ memory, length, accessMask, cellChoices, termination }) {
  if (!Array.isArray(memory) || memory.length !== 16) throw new TypeError("memory must contain 16 nibbles");
  if (!Number.isInteger(length) || length < 1 || length > 16) throw new RangeError("invalid declared length");
  if (!Number.isInteger(accessMask) || accessMask < 0 || accessMask > 0xffff) throw new RangeError("invalid access mask");
  if (!Array.isArray(cellChoices) || cellChoices.length !== 16 ||
      cellChoices.some((mask, index) => !Number.isInteger(mask) || mask < 0 || mask > ALL_VALUES || !(mask & (1 << memory[index]))))
    throw new RangeError("invalid cell choices");
  const canGeneralize = termination === "halted" || termination === "cycle";
  const cells = memory.map((value, index) => {
    const accessed = Boolean(accessMask & (1 << index));
    if (index >= length) return { index, value: 0, kind: "padding", accessed };
    const kind = canGeneralize ? cellKind(cellChoices[index]) : "fixed";
    return { index, value, kind, accessed, ...(kind === "fixed" ? {} : { choices: valuesIn(cellChoices[index]), label: choiceLabel(cellChoices[index]) }) };
  });
  const variable = cells.filter(cell => cell.choices);
  const count = kind => cells.filter(cell => cell.kind === kind).length;
  const change = (cell, offset) => cell.choices[(cell.choices.indexOf(cell.value) + 1 + offset % (cell.choices.length - 1)) % cell.choices.length];
  const variants = variable.slice(0, 3).map(cell => ({ memory: memory.with(cell.index, change(cell, cell.index)), changedCell: cell.index }));
  if (variable.length > 1) {
    const changed = variable.slice(0, 2);
    variants.push({ memory: changed.reduce((next, cell) => next.with(cell.index, change(cell, 6)), memory), changedCell: changed.map(cell => cell.index) });
  }
  return {
    cells, variants, canGeneralize,
    wildcardCount: count("wildcard"), rangeCount: count("range"), operationCount: count("operation"),
    familySize: canGeneralize ? variable.reduce((size, cell) => size * BigInt(cell.choices.length), 1n).toString() : null,
  };
}

export function patternText(cells) {
  return cells.map(cell => cell.kind === "wildcard" ? "*" : cell.choices ? `[${cell.label}]` : HEX[cell.value]).join(" ");
}
