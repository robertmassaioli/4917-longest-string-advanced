export function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function validateProfile(profile) {
  if (!profile || typeof profile !== "object") throw new TypeError("profile must be an object");
  if (!Array.isArray(profile.routes) || profile.routes.length === 0) throw new TypeError("profile.routes must be a non-empty array");
  for (const route of profile.routes) {
    if (typeof route.name !== "string" || !route.name) throw new TypeError("each route needs a name");
    if (!Number.isFinite(route.ratePerSecond) || route.ratePerSecond < 0) throw new RangeError(`${route.name}.ratePerSecond must be non-negative`);
    if (!Number.isSafeInteger(route.durationSeconds) || route.durationSeconds <= 0) throw new RangeError(`${route.name}.durationSeconds must be a positive integer`);
    if (!Number.isSafeInteger(route.maxRequests) || route.maxRequests <= 0) throw new RangeError(`${route.name}.maxRequests is required as a safety bound`);
    if (!Number.isSafeInteger(route.maxScheduledRequests) || route.maxScheduledRequests <= 0 || route.maxScheduledRequests > 5_000_000) throw new RangeError(`${route.name}.maxScheduledRequests must be between 1 and 5000000`);
    if (!Number.isSafeInteger(route.maxInFlight) || route.maxInFlight <= 0) throw new RangeError(`${route.name}.maxInFlight is required as a safety bound`);
    if (route.maxInFlight > 20_000) throw new RangeError(`${route.name}.maxInFlight may not exceed 20000`);
    if (!Number.isSafeInteger(route.timeoutMs) || route.timeoutMs <= 0) throw new RangeError(`${route.name}.timeoutMs must be positive`);
    if (!Number.isSafeInteger(route.maxRetries ?? 0) || (route.maxRetries ?? 0) < 0) throw new RangeError(`${route.name}.maxRetries must be non-negative`);
    if (typeof route.path !== "string" || !route.path.startsWith("/")) throw new TypeError(`${route.name}.path must be an absolute path`);
    if (!new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]).has(route.method ?? "GET")) throw new TypeError(`${route.name}.method is unsupported`);
  }
  if (!Number.isSafeInteger(profile.seed)) throw new TypeError("profile.seed must be an integer");
}

/** Create deterministic open-loop start offsets. Actual dispatch is measured separately. */
export function scheduledStarts(route, seed) {
  const count = scheduledCount(route);
  return Array.from({ length: count }, (_, index) => scheduledStart(route, seed, index));
}

export function scheduledCount(route) {
  if (route.ratePerSecond <= 0) return 0;
  const count = Math.min(route.maxRequests, Math.ceil(route.ratePerSecond * route.durationSeconds));
  if (count > route.maxScheduledRequests) throw new RangeError(`${route.name} exceeds maxScheduledRequests (${route.maxScheduledRequests})`);
  return count;
}

export function scheduledStart(route, seed, index) {
  const intervalMs = 1000 / route.ratePerSecond;
  const random = seededRandom((seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0)();
  return { route: route.name, sequence: index, scheduledOffsetMs: Math.max(0, Math.min(route.durationSeconds * 1000, index * intervalMs + (random - 0.5) * Math.min(intervalMs * 0.1, 10))) };
}

export function sessionMixEvents({ sessions, durationSeconds, seed, resultIntervalSeconds, statusIntervalSeconds = 30, maxEvents = 100_000 }) {
  if (!Number.isSafeInteger(sessions) || sessions <= 0) throw new RangeError("sessions must be positive");
  if (!Number.isSafeInteger(durationSeconds) || durationSeconds <= 0) throw new RangeError("durationSeconds must be positive");
  if (typeof resultIntervalSeconds !== "function" && (!Number.isSafeInteger(resultIntervalSeconds) || resultIntervalSeconds <= 0)) throw new RangeError("resultIntervalSeconds must be positive");
  const rand = seededRandom(seed);
  const events = [];
  for (let session = 0; session < sessions; session++) {
    const resultInterval = typeof resultIntervalSeconds === "function" ? resultIntervalSeconds(session) : resultIntervalSeconds;
    for (let t = rand() * resultInterval; t < durationSeconds; t += resultInterval) events.push({ session, route: "result", scheduledOffsetMs: Math.round(t * 1000) });
    for (let t = rand() * statusIntervalSeconds; t < durationSeconds; t += statusIntervalSeconds) events.push({ session, route: "status", scheduledOffsetMs: Math.round(t * 1000) });
    if (events.length > maxEvents) throw new RangeError(`session mix exceeds maxEvents (${maxEvents}); lower sessions/duration or raise the explicit bound`);
  }
  return events.sort((a, b) => a.scheduledOffsetMs - b.scheduledOffsetMs || a.session - b.session || a.route.localeCompare(b.route));
}

