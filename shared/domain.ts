/** Shared, versioned domain wire types for assigned search intervals. */

export const DOMAIN_PROTOCOL_VERSION = 3 as const;
export const UINT64_MAX = (1n << 64n) - 1n;
export const UINT64_EXCLUSIVE_END = 1n << 64n;
export const CANDIDATE_PREFIX_NIBBLES = 7;
export const CANDIDATE_SUFFIX_NIBBLES = 16 - CANDIDATE_PREFIX_NIBBLES;
/** The full nine-nibble suffix range assigned to one length-16 client. */
export const CANDIDATE_RANGE_SIZE = 1n << BigInt(CANDIDATE_SUFFIX_NIBBLES * 4);
/** Every complete nine-nibble candidate range has the same one-day lease. */
export const CANDIDATE_RANGE_LEASE_DURATION_MS = 24 * 60 * 60 * 1000;

export type DecimalUint = string;

export interface AssignedInterval {
  protocolVersion: typeof DOMAIN_PROTOCOL_VERSION;
  kind: "assigned-interval";
  jobId: string;
  campaignId: string;
  length: number;
  interval: { startId: DecimalUint; endId: DecimalUint };
  lease: { generation: DecimalUint; token: string; expiresAt: string };
  evaluator: { semanticsRevision: string; buildId: string };
}

/** Compact wire shape returned for one complete length-16 candidate range. */
export type AssignedPrefix = Omit<AssignedInterval, "interval" | "length"> & { prefix: string };

export function assignedPrefix(assignmentValue: unknown): string {
  const assignment = parseAssignedInterval(assignmentValue);
  if (assignment.length !== 16) throw new RangeError("seven-nibble prefixes require length-16 assignments");
  const start = BigInt(assignment.interval.startId);
  if (BigInt(assignment.interval.endId) - start !== CANDIDATE_RANGE_SIZE || start % CANDIDATE_RANGE_SIZE !== 0n)
    throw new RangeError("assignment must cover one complete nine-nibble suffix range");
  return (start >> BigInt(CANDIDATE_SUFFIX_NIBBLES * 4)).toString(16).padStart(CANDIDATE_PREFIX_NIBBLES, "0");
}

/** Convert an internal interval assignment to the compact prefix-only wire shape. */
export function assignedPrefixWire(assignmentValue: unknown): AssignedInterval | AssignedPrefix {
  const assignment = parseAssignedInterval(assignmentValue);
  if (assignment.length !== 16) return assignment;
  const { interval: _interval, length: _length, ...identity } = assignment;
  return { ...identity, prefix: assignedPrefix(assignment) };
}

export interface CanonicalUnitResult {
  protocolVersion: typeof DOMAIN_PROTOCOL_VERSION;
  kind: "unit-result";
  jobId: string;
  campaignId: string;
  leaseGeneration: DecimalUint;
  evaluator: { semanticsRevision: string; buildId: string };
  outcomes: {
    halted: DecimalUint;
    cycled: DecimalUint;
    pruned: DecimalUint;
    errors: DecimalUint;
  };
  /** Best score and tied programs among retained winners, grouped by effective program length. */
  winnersByLength: Record<string, {
    bestScore: DecimalUint;
    /** The lowest MAX_LISTED_WINNERS claimed ties, sorted by candidate ID. */
    winners: Array<{ id: DecimalUint }>;
    /** Every claimed tie. Present only when some are not listed. */
    tiedPrograms?: DecimalUint;
  }>;
  validation: {
    report: "reported";
    winnerReplay: "pending" | "validated" | "rejected";
    assurance: "unselected" | "pending" | "accepted" | "rejected";
  };
}

/** Programs can tie in their hundreds of millions, so only this many are listed per length. */
export const MAX_LISTED_WINNERS = 1_000;

/** Added only when needed, so results that list every tie keep their digest. */
const unlistedTies = (bucket: { tiedPrograms?: DecimalUint }): DecimalUint[] =>
  bucket.tiedPrograms === undefined ? [] : [bucket.tiedPrograms];

/**
 * Exact v3 internal digest bytes: UTF-8 JSON for this fixed-order array. The
 * assigned range and fixed campaign length come from the assignment; the
 * worker does not transmit a digest. The server uses this for idempotency.
 * Coordinator-only validation state is deliberately excluded.
 */
export function canonicalUnitResultBytes(result: CanonicalUnitResult, assignmentValue: unknown): string {
  const assignment = parseAssignedInterval(assignmentValue);
  return JSON.stringify([
    "proposal18-unit-result-v3",
    result.protocolVersion,
    result.kind,
    result.jobId,
    result.campaignId,
    assignment.interval.startId,
    assignment.interval.endId,
    result.leaseGeneration,
    result.evaluator.semanticsRevision,
    result.evaluator.buildId,
    result.outcomes.halted,
    result.outcomes.cycled,
    result.outcomes.pruned,
    result.outcomes.errors,
    Object.keys(result.winnersByLength).sort((a, b) => Number(a) - Number(b)).map(length => [
      length,
      result.winnersByLength[length]!.bestScore,
      result.winnersByLength[length]!.winners.map(winner => winner.id),
      ...unlistedTies(result.winnersByLength[length]!),
    ]),
  ]);
}

/**
 * Canonical content used to decide whether two independently assigned jobs
 * found the same range result. Unlike the per-submission digest above, this
 * omits job, run, and lease identity while retaining the campaign, assigned
 * range, evaluator version, every outcome count, every best score, and every
 * listed winner ID and tie count. Parsing first validates each result against its own
 * assignment and normalizes decimal values and winner ordering.
 */
export function canonicalRangeFindingBytes(resultValue: unknown, assignmentValue: unknown): string {
  const assignment = parseAssignedInterval(assignmentValue);
  const result = parseCanonicalUnitResult(resultValue, assignment);
  return JSON.stringify([
    "proposal29-range-finding-v1",
    result.protocolVersion,
    result.campaignId,
    assignment.length,
    assignment.interval.startId,
    assignment.interval.endId,
    result.evaluator.semanticsRevision,
    result.evaluator.buildId,
    result.outcomes.halted,
    result.outcomes.cycled,
    result.outcomes.pruned,
    result.outcomes.errors,
    Object.keys(result.winnersByLength).sort((a, b) => Number(a) - Number(b)).map(length => [
      length,
      result.winnersByLength[length]!.bestScore,
      result.winnersByLength[length]!.winners.map(winner => winner.id),
      ...unlistedTies(result.winnersByLength[length]!),
    ]),
  ]);
}

/** Effective length trims zero padding at the end of a fixed-width program. */
export function effectiveProgramLength(candidateId: bigint, declaredLength: number): number {
  let length = declaredLength;
  let remaining = candidateId;
  while (length > 1 && remaining % 16n === 0n) {
    length -= 1;
    remaining >>= 4n;
  }
  return length;
}

const UINT_DECIMAL = /^(0|[1-9][0-9]*)$/;

function object(value: unknown, label: string, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const result = value as Record<string, unknown>;
  for (const key of Object.keys(result)) {
    if (!keys.includes(key)) throw new TypeError(`${label} has unknown field ${key}`);
  }
  for (const key of keys) {
    if (!(key in result)) throw new TypeError(`${label} is missing field ${key}`);
  }
  return result;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

/** Parse canonical unsigned decimal text without ever routing it through Number. */
export function parseDecimalUint(value: unknown, label = "value", max = UINT64_MAX): bigint {
  if (typeof value !== "string" || !UINT_DECIMAL.test(value)) {
    throw new TypeError(`${label} must be a canonical unsigned decimal string`);
  }
  const parsed = BigInt(value);
  if (parsed > max) throw new RangeError(`${label} exceeds its allowed maximum`);
  return parsed;
}

/** Return the exact candidate-space size for a declared length (1–16). */
export function candidateSpaceSize(length: unknown): bigint {
  if (!Number.isInteger(length) || (length as number) < 1 || (length as number) > 16) {
    throw new RangeError("length must be an integer from 1 through 16");
  }
  return 1n << (4n * BigInt(length as number));
}

/** End of the current fixed-prefix range; length 16 varies its final nine nibbles. */
export function candidatePrefixRangeEnd(length: unknown, startId: bigint): bigint {
  const domainEnd = candidateSpaceSize(length);
  if (startId < 0n || startId >= domainEnd) throw new RangeError("startId is outside the candidate space");
  const suffixNibbles = Math.min(CANDIDATE_SUFFIX_NIBBLES, length as number);
  const rangeSize = 1n << BigInt(suffixNibbles * 4);
  const nextBoundary = (startId / rangeSize + 1n) * rangeSize;
  return nextBoundary < domainEnd ? nextBoundary : domainEnd;
}

/** Validate and normalize the versioned assignment wire object. */
export function parseAssignedInterval(value: unknown): AssignedInterval {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("assignment must be an object");
  const hasPrefix = "prefix" in value;
  const wire = object(value, "assignment", hasPrefix
    ? ["protocolVersion", "kind", "jobId", "campaignId", "prefix", "lease", "evaluator"]
    : ["protocolVersion", "kind", "jobId", "campaignId", "length", "interval", "lease", "evaluator"]);
  if (wire.protocolVersion !== DOMAIN_PROTOCOL_VERSION) throw new RangeError("unsupported protocolVersion");
  if (wire.kind !== "assigned-interval") throw new TypeError("kind must be assigned-interval");
  const length = hasPrefix ? 16 : wire.length;
  const domainEnd = candidateSpaceSize(length);
  let start: bigint, end: bigint;
  if (hasPrefix) {
    const prefix = text(wire.prefix, "prefix");
    if (length !== 16 || !/^[0-9a-f]{7}$/.test(prefix)) throw new TypeError("prefix must be seven lowercase hexadecimal nibbles for a length-16 assignment");
    start = BigInt(`0x${prefix}`) << BigInt(CANDIDATE_SUFFIX_NIBBLES * 4);
    end = start + CANDIDATE_RANGE_SIZE;
  } else {
    const interval = object(wire.interval, "interval", ["startId", "endId"]);
    start = parseDecimalUint(interval.startId, "interval.startId", UINT64_MAX);
    end = parseDecimalUint(interval.endId, "interval.endId", domainEnd);
  }
  if (end > domainEnd) throw new RangeError("assignment range exceeds the candidate domain");
  if (start >= end) throw new RangeError("interval must be non-empty and half-open");

  const lease = object(wire.lease, "lease", ["generation", "token", "expiresAt"]);
  const generation = parseDecimalUint(lease.generation, "lease.generation", UINT64_MAX);
  if (generation === 0n) throw new RangeError("lease.generation must be positive");
  const expiresAt = text(lease.expiresAt, "lease.expiresAt");
  const expiryMillis = Date.parse(expiresAt);
  const canonicalExpiry = Number.isFinite(expiryMillis) ? new Date(expiryMillis).toISOString() : "";
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(expiresAt) ||
      (expiresAt !== canonicalExpiry && expiresAt !== canonicalExpiry.replace(".000Z", "Z"))) {
    throw new TypeError("lease.expiresAt must be an ISO-8601 UTC timestamp");
  }
  const evaluator = object(wire.evaluator, "evaluator", ["semanticsRevision", "buildId"]);

  return {
    protocolVersion: DOMAIN_PROTOCOL_VERSION,
    kind: "assigned-interval",
    jobId: text(wire.jobId, "jobId"),
    campaignId: text(wire.campaignId, "campaignId"),
    length: length as number,
    interval: { startId: start.toString(), endId: end.toString() },
    lease: {
      generation: generation.toString(),
      token: text(lease.token, "lease.token"),
      expiresAt,
    },
    evaluator: {
      semanticsRevision: text(evaluator.semanticsRevision, "evaluator.semanticsRevision"),
      buildId: text(evaluator.buildId, "evaluator.buildId"),
    },
  };
}

/**
 * Validate a worker report against its server-assigned interval and return a
 * canonical, deterministic representation. This validates shape/accounting;
 * it does not prove that the reported tie set is exhaustive.
 */
export function parseCanonicalUnitResult(value: unknown, assignmentValue: unknown): CanonicalUnitResult {
  const assignment = parseAssignedInterval(assignmentValue);
  const wire = object(value, "unit result", [
    "protocolVersion", "kind", "jobId", "campaignId", "leaseGeneration",
    "evaluator", "outcomes", "winnersByLength",
  ]);
  if (wire.protocolVersion !== DOMAIN_PROTOCOL_VERSION) throw new RangeError("unsupported protocolVersion");
  if (wire.kind !== "unit-result") throw new TypeError("kind must be unit-result");
  const jobId = text(wire.jobId, "jobId");
  const campaignId = text(wire.campaignId, "campaignId");
  if (jobId !== assignment.jobId || campaignId !== assignment.campaignId) {
    throw new RangeError("unit result identity does not match its assignment");
  }
  const start = BigInt(assignment.interval.startId);
  const end = BigInt(assignment.interval.endId);
  const leaseGeneration = parseDecimalUint(wire.leaseGeneration, "leaseGeneration", UINT64_MAX);
  if (leaseGeneration.toString() !== assignment.lease.generation) {
    throw new RangeError("unit result lease generation does not match its assignment");
  }
  const evaluator = object(wire.evaluator, "evaluator", ["semanticsRevision", "buildId"]);
  const semanticsRevision = text(evaluator.semanticsRevision, "evaluator.semanticsRevision");
  const buildId = text(evaluator.buildId, "evaluator.buildId");
  if (semanticsRevision !== assignment.evaluator.semanticsRevision || buildId !== assignment.evaluator.buildId) {
    throw new RangeError("unit result evaluator does not match its assignment");
  }

  const outcomes = object(wire.outcomes, "outcomes", ["halted", "cycled", "pruned", "errors"]);
  const counts = {
    halted: parseDecimalUint(outcomes.halted, "outcomes.halted", UINT64_EXCLUSIVE_END),
    cycled: parseDecimalUint(outcomes.cycled, "outcomes.cycled", UINT64_EXCLUSIVE_END),
    pruned: parseDecimalUint(outcomes.pruned, "outcomes.pruned", UINT64_EXCLUSIVE_END),
    errors: parseDecimalUint(outcomes.errors, "outcomes.errors", UINT64_EXCLUSIVE_END),
  };
  if (counts.errors !== 0n) {
    throw new RangeError("errors block exact completion of an assigned interval");
  }
  if (Object.values(counts).reduce((sum, count) => sum + count, 0n) !== end - start) {
    throw new RangeError("terminal outcome counts must exactly cover the assigned interval");
  }

  if (wire.winnersByLength === null || typeof wire.winnersByLength !== "object" || Array.isArray(wire.winnersByLength))
    throw new TypeError("winnersByLength must be an object keyed by effective program length");
  const winnersByLength: CanonicalUnitResult["winnersByLength"] = {};
  const seenWinnerIds = new Set<string>();
  let winnerCount = 0n;
  for (const [key, rawBucket] of Object.entries(wire.winnersByLength).sort(([a], [b]) => Number(a) - Number(b))) {
    if (!/^(?:[1-9]|1[0-6])$/.test(key) || Number(key) > assignment.length)
      throw new RangeError(`winnersByLength key ${key} is outside the assigned program lengths`);
    const hasTieCount = rawBucket !== null && typeof rawBucket === "object" && "tiedPrograms" in rawBucket;
    const bucket = object(rawBucket, `winnersByLength.${key}`,
      ["bestScore", "winners", ...(hasTieCount ? ["tiedPrograms"] : [])]);
    const bestScore = parseDecimalUint(bucket.bestScore, `winnersByLength.${key}.bestScore`).toString();
    if (!Array.isArray(bucket.winners)) throw new TypeError(`winnersByLength.${key}.winners must be an array`);
    if (bucket.winners.length === 0)
      throw new RangeError(`winnersByLength.${key} must be omitted when its winner set is empty`);
    const winners = bucket.winners.map((item, index) => {
      const winner = object(item, `winnersByLength.${key}.winners[${index}]`, ["id"]);
      const id = parseDecimalUint(winner.id, `winnersByLength.${key}.winners[${index}].id`, UINT64_MAX);
      if (id < start || id >= end) throw new RangeError(`winnersByLength.${key} contains an ID outside the assigned interval`);
      if (effectiveProgramLength(id, assignment.length) !== Number(key))
        throw new RangeError(`winner ${id} does not have effective program length ${key}`);
      const normalizedId = id.toString();
      if (seenWinnerIds.has(normalizedId)) throw new RangeError("winnersByLength contains duplicate IDs");
      seenWinnerIds.add(normalizedId);
      return { id: normalizedId };
    });
    winners.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
    let tied = BigInt(winners.length);
    if (hasTieCount) {
      const claimed = parseDecimalUint(bucket.tiedPrograms, `winnersByLength.${key}.tiedPrograms`, UINT64_MAX);
      if (winners.length !== MAX_LISTED_WINNERS || claimed <= tied)
        throw new RangeError(`winnersByLength.${key}.tiedPrograms is only for ties beyond ${MAX_LISTED_WINNERS} listed winners`);
      tied = claimed;
    }
    winnerCount += tied;
    // Clients from before the limit list every tie, so trim them to the same form.
    const listed = winners.slice(0, MAX_LISTED_WINNERS);
    winnersByLength[key] = { bestScore, winners: listed,
      ...(tied > BigInt(listed.length) ? { tiedPrograms: tied.toString() } : {}) };
  }
  if (winnerCount > counts.halted) throw new RangeError("reported winner set cannot exceed the halted candidate count");

  return {
    protocolVersion: DOMAIN_PROTOCOL_VERSION,
    kind: "unit-result",
    jobId,
    campaignId,
    leaseGeneration: leaseGeneration.toString(),
    evaluator: { semanticsRevision, buildId },
    outcomes: {
      halted: counts.halted.toString(),
      cycled: counts.cycled.toString(),
      pruned: counts.pruned.toString(),
      errors: counts.errors.toString(),
    },
    winnersByLength,
    // These are coordinator-maintained states, never worker claims.
    validation: { report: "reported", winnerReplay: "pending", assurance: "unselected" },
  };
}
