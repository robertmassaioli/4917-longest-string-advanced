export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];
}

export class RouteMetrics {
  #sampleLimit;
  #routes = new Map();
  constructor(sampleLimit = 20_000) { this.#sampleLimit = sampleLimit; }
  record(name, sample, { offered = true } = {}) {
    let data = this.#routes.get(name);
    if (!data) { data = { scheduled: 0, started: 0, completed: 0, retries: 0, statuses: {}, errors: 0, latenciesMs: [], schedulingLagMs: [], maxLagMs: null }; this.#routes.set(name, data); }
    if (offered) data.scheduled++;
    if (sample.startedAtMs !== undefined) {
      data.started++;
      const lag = Math.max(0, sample.startedAtMs - sample.scheduledAtMs);
      data.maxLagMs = data.maxLagMs === null ? lag : Math.max(data.maxLagMs, lag);
      pushBounded(data.schedulingLagMs, lag, data.started, this.#sampleLimit);
    }
    if (sample.latencyMs !== undefined) { data.completed++; pushBounded(data.latenciesMs, sample.latencyMs, data.completed, this.#sampleLimit); }
    if (sample.status !== undefined) data.statuses[sample.status] = (data.statuses[sample.status] ?? 0) + 1;
    if (sample.error) data.errors++;
    data.retries += sample.retries ?? 0;
  }
  snapshot(durationSeconds, routeDurations = {}) {
    return Object.fromEntries([...this.#routes].map(([name, data]) => [name, {
      offered: data.scheduled,
      achieved: data.started,
      offeredPerSecond: routeDurations[name] ? data.scheduled / routeDurations[name] : null,
      achievedPerSecond: durationSeconds > 0 ? data.started / durationSeconds : null,
      completed: data.completed,
      retries: data.retries,
      errors: data.errors,
      statuses: data.statuses,
      latencyMs: { p50: percentile(data.latenciesMs, 0.50), p95: percentile(data.latenciesMs, 0.95), p99: percentile(data.latenciesMs, 0.99) },
      schedulingLagMs: { p50: percentile(data.schedulingLagMs, 0.50), p95: percentile(data.schedulingLagMs, 0.95), p99: percentile(data.schedulingLagMs, 0.99), max: data.maxLagMs },
    }]));
  }
}

function pushBounded(values, value, ordinal, limit) {
  values.push(value);
  if (values.length > limit) values.splice((ordinal * 2654435761 >>> 0) % values.length, 1);
}
