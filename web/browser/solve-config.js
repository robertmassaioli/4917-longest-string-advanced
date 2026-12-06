export function parsePositiveWholeNumber(value, maximum, name) {
  const text = String(value).trim();
  if (!/^[0-9]+$/.test(text)) throw new RangeError(`${name} must be a positive whole number`);
  const parsed = BigInt(text);
  if (parsed < 1n || parsed > BigInt(maximum)) throw new RangeError(`${name} must be between 1 and ${maximum}`);
  return parsed;
}

export function buildRunStopCondition(mode, config = {}) {
  if (mode === "duration") {
    if (!Number.isSafeInteger(config.durationMs) || config.durationMs <= 0)
      throw new RangeError("Duration must be a positive whole number of milliseconds");
    return { kind: "duration", durationMs: config.durationMs };
  }
  if (mode === "deadline") {
    if (typeof config.deadlineAt !== "string" || config.deadlineAt.length === 0)
      throw new RangeError("Deadline must be a resolved UTC instant");
    return { kind: "deadline", deadlineAt: config.deadlineAt };
  }
  if (mode === "count" || mode === "manual") return { kind: mode };
  throw new RangeError("Choose a supported run mode");
}
