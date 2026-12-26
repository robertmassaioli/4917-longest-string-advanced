export const MAX_LENGTH = 16;
export const DOMAIN_END = 1n << 64n;
// Programs can tie in their hundreds of millions. Each result lists the lowest IDs, up
// to this many per program length, and counts the rest.
export const MAX_LISTED_WINNERS = 1_000;

/** The per-length winners of a result, with the tie count only when some are unlisted. */
export function winnerSummary({ bestScore, winners, tiedPrograms }) {
  return { bestScore: bestScore.toString(), winners,
    ...(tiedPrograms > BigInt(winners.length) ? { tiedPrograms: tiedPrograms.toString() } : {}) };
}

export function parseExactDecimal(value, label = "integer") {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new TypeError(`${label} must be a canonical non-negative decimal string`);
  }
  return BigInt(value);
}

export function domainSize(length) {
  validateLength(length);
  return 1n << BigInt(4 * length);
}

export function validateLength(length) {
  if (!Number.isInteger(length) || length < 1 || length > MAX_LENGTH) {
    throw new RangeError("declared program length must be an integer from 1 through 16");
  }
}

export function validateInterval(length, startText, endText) {
  const start = parseExactDecimal(startText, "range start");
  const end = parseExactDecimal(endText, "range end");
  const limit = domainSize(length);
  if (start >= end || end > limit) throw new RangeError("range must satisfy 0 <= start < end <= domain size");
  return { start, end };
}

export function decodeProgramId(idText, length) {
  validateLength(length);
  let id = parseExactDecimal(idText, "candidate ID");
  if (id >= domainSize(length)) throw new RangeError("candidate ID is outside its declared length");
  const program = Array(length);
  for (let i = length - 1; i >= 0; --i) {
    program[i] = Number(id & 15n);
    id >>= 4n;
  }
  return [...program, ...Array(16 - length).fill(0)];
}

export function encodeProgramId(program, length = program.length) {
  validateLength(length);
  if (program.length < length) throw new RangeError("program is shorter than declared length");
  let id = 0n;
  for (let i = 0; i < length; ++i) {
    const nibble = program[i];
    if (!Number.isInteger(nibble) || nibble < 0 || nibble > 15) throw new RangeError("program cells must be nibbles");
    id = (id << 4n) | BigInt(nibble);
  }
  return id.toString(10);
}

export function splitU64(decimal) {
  const value = parseExactDecimal(decimal);
  if (value < 0n || value >= DOMAIN_END) throw new RangeError("value must fit in an unsigned 64-bit integer");
  return { lo: Number(value & 0xffff_ffffn), hi: Number(value >> 32n) };
}

export function joinU64({ lo, hi }) {
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || hi < 0 || lo > 0xffff_ffff || hi > 0xffff_ffff) {
    throw new RangeError("u32 words must be unsigned 32-bit integers");
  }
  return ((BigInt(hi) << 32n) | BigInt(lo)).toString(10);
}
