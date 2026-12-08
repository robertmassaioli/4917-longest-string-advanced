/** Shared, versioned domain wire types for assigned search intervals. */

export const DOMAIN_PROTOCOL_VERSION = 1 as const;
export const UINT64_MAX = (1n << 64n) - 1n;
export const UINT64_EXCLUSIVE_END = 1n << 64n;
export const CANDIDATE_PREFIX_NIBBLES = 7;
export const CANDIDATE_SUFFIX_NIBBLES = 16 - CANDIDATE_PREFIX_NIBBLES;
/** The full nine-nibble suffix range assigned to one length-16 client. */
export const CANDIDATE_RANGE_SIZE = 1n << BigInt(CANDIDATE_SUFFIX_NIBBLES * 4);
/** Maximum age for one batch lease; actual expiry is derived from its measured work estimate. */
export const MAX_LEASE_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
/** Conservative fallback matching the existing ~4.4-day single-core range estimate. */
export const DEFAULT_CANDIDATES_PER_SECOND = 182_400;

export function estimatedLeaseDurationMs(requestedRanges: unknown, candidatesPerSecond: unknown,
  maxLeaseDurationMs = MAX_LEASE_DURATION_MS): number {
  if (!Number.isSafeInteger(requestedRanges) || (requestedRanges as number) < 1 || (requestedRanges as number) > 10)
    throw new RangeError("requestedRanges must be an integer between 1 and 10");
  if (!Number.isSafeInteger(candidatesPerSecond) || (candidatesPerSecond as number) < 1)
    throw new RangeError("estimated candidates per second must be a positive safe integer");
  if (!Number.isSafeInteger(maxLeaseDurationMs) || maxLeaseDurationMs < 1)
    throw new RangeError("maximum lease duration must be a positive safe integer");
  const rate = BigInt(candidatesPerSecond as number);
  const workMs = CANDIDATE_RANGE_SIZE * BigInt(requestedRanges as number) * 2_000n;
  const durationMs = (workMs + rate - 1n) / rate;
  if (durationMs > BigInt(maxLeaseDurationMs))
    throw new RangeError("estimated batch duration exceeds the maximum lease window");
  return Number(durationMs);
}

export type DecimalUint = string;

export interface AssignedInterval {
  protocolVersion: typeof DOMAIN_PROTOCOL_VERSION;
  kind: "assigned-interval";
  jobId: string;
  campaignId: string;
  runId: string;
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
  runId: string;
  length: number;
  interval: { startId: DecimalUint; endId: DecimalUint };
  leaseGeneration: DecimalUint;
  evaluator: { semanticsRevision: string; buildId: string };
  outcomes: {
    halted: DecimalUint;
    cycled: DecimalUint;
    pruned: DecimalUint;
    errors: DecimalUint;
  };
  /** Null means the interval reported no halting candidates. */
  bestScore: DecimalUint | null;
  /** Complete claimed tie set, sorted by candidate ID; never a first/count-only summary. */
  winners: Array<{ id: DecimalUint; score: DecimalUint }>;
  validation: {
    report: "reported";
    winnerReplay: "pending" | "validated" | "rejected";
    assurance: "unselected" | "pending" | "accepted" | "rejected";
  };
}

/**
 * Exact v1 content-hash bytes: UTF-8 JSON for this fixed-order array. The
 * worker and coordinator implement the same array in plain browser JS. The
 * coordinator-only validation state is deliberately excluded.
 */
export function canonicalUnitResultBytes(result: CanonicalUnitResult): string {
  return JSON.stringify([
    "proposal18-unit-result-v1",
    result.protocolVersion,
    result.kind,
    result.jobId,
    result.campaignId,
    result.runId,
    result.length,
    result.interval.startId,
    result.interval.endId,
    result.leaseGeneration,
    result.evaluator.semanticsRevision,
    result.evaluator.buildId,
    result.outcomes.halted,
    result.outcomes.cycled,
    result.outcomes.pruned,
    result.outcomes.errors,
    result.bestScore,
    result.winners.map(winner => [winner.id, winner.score]),
  ]);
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
    ? ["protocolVersion", "kind", "jobId", "campaignId", "runId", "prefix", "lease", "evaluator"]
    : ["protocolVersion", "kind", "jobId", "campaignId", "runId", "length", "interval", "lease", "evaluator"]);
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
    runId: text(wire.runId, "runId"),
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
    "protocolVersion", "kind", "jobId", "campaignId", "runId", "length", "interval", "leaseGeneration",
    "evaluator", "outcomes", "bestScore", "winners",
  ]);
  if (wire.protocolVersion !== DOMAIN_PROTOCOL_VERSION) throw new RangeError("unsupported protocolVersion");
  if (wire.kind !== "unit-result") throw new TypeError("kind must be unit-result");
  const jobId = text(wire.jobId, "jobId");
  const campaignId = text(wire.campaignId, "campaignId");
  const runId = text(wire.runId, "runId");
  if (jobId !== assignment.jobId || campaignId !== assignment.campaignId || runId !== assignment.runId) {
    throw new RangeError("unit result identity does not match its assignment");
  }
  if (wire.length !== assignment.length) throw new RangeError("unit result length does not match its assignment");

  const interval = object(wire.interval, "interval", ["startId", "endId"]);
  const start = parseDecimalUint(interval.startId, "interval.startId", UINT64_MAX);
  const end = parseDecimalUint(interval.endId, "interval.endId", candidateSpaceSize(assignment.length));
  if (start.toString() !== assignment.interval.startId || end.toString() !== assignment.interval.endId) {
    throw new RangeError("unit result interval does not match its assignment");
  }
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

  let bestScore: string | null;
  if (wire.bestScore === null) bestScore = null;
  else bestScore = parseDecimalUint(wire.bestScore, "bestScore").toString();
  if (!Array.isArray(wire.winners)) throw new TypeError("winners must be an array");
  if (bestScore === null && wire.winners.length !== 0) {
    throw new RangeError("bestScore must be null exactly when the reported winner set is empty");
  }
  const winners = wire.winners.map((item, index) => {
    const winner = object(item, `winners[${index}]`, ["id", "score"]);
    const id = parseDecimalUint(winner.id, `winners[${index}].id`, UINT64_MAX);
    const score = parseDecimalUint(winner.score, `winners[${index}].score`, UINT64_MAX);
    if (id < start || id >= end) throw new RangeError(`winners[${index}].id is outside the assigned interval`);
    if (bestScore === null || score.toString() !== bestScore) {
      throw new RangeError(`winners[${index}].score does not equal bestScore`);
    }
    return { id: id.toString(), score: score.toString() };
  });
  winners.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));
  for (let index = 1; index < winners.length; index += 1) {
    if (winners[index - 1]!.id === winners[index]!.id) throw new RangeError("winners contains duplicate IDs");
  }
  if (BigInt(winners.length) > counts.halted) {
    throw new RangeError("reported winner set cannot exceed the halted candidate count");
  }
  if ((bestScore === null) !== (winners.length === 0)) {
    throw new RangeError("bestScore must be null exactly when the reported winner set is empty");
  }

  return {
    protocolVersion: DOMAIN_PROTOCOL_VERSION,
    kind: "unit-result",
    jobId,
    campaignId,
    runId,
    length: assignment.length,
    interval: { startId: start.toString(), endId: end.toString() },
    leaseGeneration: leaseGeneration.toString(),
    evaluator: { semanticsRevision, buildId },
    outcomes: {
      halted: counts.halted.toString(),
      cycled: counts.cycled.toString(),
      pruned: counts.pruned.toString(),
      errors: counts.errors.toString(),
    },
    bestScore,
    winners,
    // These are coordinator-maintained states, never worker claims.
    validation: { report: "reported", winnerReplay: "pending", assurance: "unselected" },
  };
}
