import { performance } from "node:perf_hooks";
import { RouteMetrics } from "./metrics.mjs";
import { scheduledCount, scheduledStart, validateProfile } from "./workload.mjs";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function runProfile(profile, { baseUrl, fetchImpl = fetch, now = () => performance.now(), sleepImpl = sleep } = {}) {
  validateProfile(profile);
  if (!baseUrl) throw new TypeError("baseUrl is required; the harness has no default target");
  const base = new URL(baseUrl);
  const metrics = new RouteMetrics();
  const cursors = profile.routes.map(route => ({ route, seed: profile.seed ^ hashName(route.name), count: scheduledCount(route), index: 0 }));
  const startedAt = now();
  const activeByRoute = new Map(profile.routes.map(route => [route.name, 0]));
  const running = new Set();
  let aborted = false;
  while (cursors.some(cursor => cursor.index < cursor.count) || running.size > 0) {
    const elapsed = now() - startedAt;
    let dispatched = false;
    while (true) {
      const cursor = pickCursor(cursors, activeByRoute, elapsed);
      if (!cursor) break;
      const task = { ...scheduledStart(cursor.route, cursor.seed, cursor.index), route: cursor.route };
      cursor.index++;
      dispatched = true;
      const taskPromise = execute(task, base, startedAt, metrics, fetchImpl, now).finally(() => {
        activeByRoute.set(task.route.name, activeByRoute.get(task.route.name) - 1);
        running.delete(taskPromise);
      });
      activeByRoute.set(task.route.name, activeByRoute.get(task.route.name) + 1);
      running.add(taskPromise);
    }
    if (cursors.some(cursor => cursor.index < cursor.count) && !dispatched) {
      const waitCursor = pickCursor(cursors, activeByRoute, Infinity);
      const task = waitCursor ? scheduledStart(waitCursor.route, waitCursor.seed, waitCursor.index) : null;
      const waitForTime = task ? Math.max(1, task.scheduledOffsetMs - (now() - startedAt)) : 20;
      if (running.size) await Promise.race([Promise.race(running), sleepImpl(Math.min(waitForTime, 20))]);
      else await sleepImpl(Math.min(waitForTime, 20));
      if (profile.signal?.aborted) aborted = true;
    } else if (running.size) await Promise.race(running);
    if (profile.signal?.aborted) { aborted = true; break; }
  }
  await Promise.allSettled(running);
  const durationSeconds = Math.max(0.001, (now() - startedAt) / 1000);
  const routeDurations = Object.fromEntries(profile.routes.map(route => [route.name, route.durationSeconds]));
  return { schema: "p18-capacity-report-v1", startedAt: new Date().toISOString(), durationSeconds, target: base.origin, profile: profile.name ?? "unnamed", seed: profile.seed, aborted, routes: metrics.snapshot(durationSeconds, routeDurations) };
}

function pickCursor(cursors, activeByRoute, elapsed) {
  let chosen;
  let chosenEvent;
  for (const cursor of cursors) {
    if (cursor.index >= cursor.count || (activeByRoute.get(cursor.route.name) ?? 0) >= cursor.route.maxInFlight) continue;
    const event = scheduledStart(cursor.route, cursor.seed, cursor.index);
    if (event.scheduledOffsetMs > elapsed) continue;
    if (!chosenEvent || event.scheduledOffsetMs < chosenEvent.scheduledOffsetMs ||
        (event.scheduledOffsetMs === chosenEvent.scheduledOffsetMs && cursor.route.name < chosen.route.name)) {
      chosen = cursor;
      chosenEvent = event;
    }
  }
  return chosen;
}

async function execute(task, base, originMs, metrics, fetchImpl, now) {
  const { route, scheduledOffsetMs } = task;
  const scheduledAtMs = originMs + scheduledOffsetMs;
  let retries = 0;
  let result;
  for (;;) {
    const startedAtMs = now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("request timed out")), route.timeoutMs);
    try {
      const headers = { ...(route.headers ?? {}) };
      let body;
      if (route.body !== undefined) { headers["content-type"] ??= "application/json"; body = JSON.stringify(route.body); }
      const response = await fetchImpl(new URL(route.path, base), { method: route.method ?? "GET", headers, body, signal: controller.signal });
      await response.arrayBuffer();
      result = { startedAtMs, scheduledAtMs, latencyMs: now() - startedAtMs, status: response.status, retries: retries > 0 ? 1 : 0, error: response.status >= 500 };
      metrics.record(route.name, result, { offered: retries === 0 });
      if (!route.retryStatuses?.includes(response.status) || retries >= (route.maxRetries ?? 0)) break;
    } catch (error) {
      result = { startedAtMs, scheduledAtMs, latencyMs: now() - startedAtMs, retries: retries > 0 ? 1 : 0, error: String(error?.name ?? error) };
      metrics.record(route.name, result, { offered: retries === 0 });
      if (retries >= (route.maxRetries ?? 0)) break;
    } finally { clearTimeout(timeout); }
    retries++;
    if (route.retryDelayMs) await new Promise(resolve => setTimeout(resolve, route.retryDelayMs));
  }
}

function hashName(value) { let hash = 2166136261; for (const char of value) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619); return hash >>> 0; }
