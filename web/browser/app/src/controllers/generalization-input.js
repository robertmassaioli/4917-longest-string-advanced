import { decodeProgramId, encodeProgramId, parseExactDecimal, validateLength } from "../../../candidate-range.js";

const nibbleValues = "0123456789ABCDEF";

export function parseGeneralizationInput({ mode, input, length }) {
  validateLength(length);
  if (typeof input !== "string" || !input.trim()) throw new TypeError("Enter a candidate program or ID.");
  if (mode === "id") {
    const id = parseExactDecimal(input.trim(), "candidate ID");
    const memory = decodeProgramId(id.toString(), length);
    return { id: id.toString(), length, memory };
  }
  if (mode !== "program") throw new TypeError("Choose a program or candidate ID.");
  const compact = input.replace(/[\s,]+/g, "").toUpperCase();
  if (!/^[0-9A-F]{1,16}$/.test(compact)) throw new TypeError("Enter 1–16 hexadecimal nibbles (0–F), separated by spaces or commas.");
  if (compact.length !== length) throw new RangeError(`The declared length is ${length}, but the program contains ${compact.length} nibbles.`);
  const values = [...compact].map(value => nibbleValues.indexOf(value));
  const memory = values.concat(Array(16 - length).fill(0));
  return { id: encodeProgramId(values, length), length, memory };
}

export function formatMemoryPattern(cells) {
  return cells.map(cell => cell.kind === "wildcard" ? "*" : nibbleValues[cell.value]).join(" ");
}
