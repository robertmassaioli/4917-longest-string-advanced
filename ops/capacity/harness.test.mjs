import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { runProfile } from "./harness.mjs";
import { RouteMetrics, percentile } from "./metrics.mjs";
import { scheduledStarts, sessionMixEvents, validateProfile } from "./workload.mjs";

test("seeded offered-rate starts and session mix are reproducible", () => {
  const route = { name: "read", ratePerSecond: 10, durationSeconds: 2, maxRequests: 20, maxScheduledRequests: 20 };
  assert.deepEqual(scheduledStarts(route, 42), scheduledStarts(route, 42));
  const first = sessionMixEvents({ sessions: 10, durationSeconds: 60, seed: 99, resultIntervalSeconds: session => session < 5 ? 5 : 30 });
  assert.deepEqual(first, sessionMixEvents({ sessions: 10, durationSeconds: 60, seed: 99, resultIntervalSeconds: session => session < 5 ? 5 : 30 }));
  assert.ok(first.some(event => event.route === "status"));
  assert.throws(() => sessionMixEvents({ sessions: 10, durationSeconds: 60, seed: 99, resultIntervalSeconds: 5, maxEvents: 1 }), /maxEvents/);
});

test("profile requires explicit request, concurrency, timeout, and event bounds", () => {
  assert.throws(() => validateProfile({ seed: 1, routes: [{ name: "x", path: "/" }] }), /ratePerSecond/);
});

test("metrics retain bounded samples while counting all offers and attempts", () => {
  const metrics = new RouteMetrics(3);
  for (let i = 0; i < 10; i++) metrics.record("r", { startedAtMs: i + 10, scheduledAtMs: i, latencyMs: i, status: 200, retries: i > 0 ? 1 : 0 }, { offered: i === 0 });
  const route = metrics.snapshot().r;
  assert.equal(route.offered, 1);
  assert.equal(route.achieved, 10);
  assert.equal(route.completed, 10);
  assert.equal(route.retries, 9);
  assert.equal(route.statuses[200], 10);
  assert.ok(route.schedulingLagMs.p99 >= route.schedulingLagMs.p50);
  assert.equal(percentile([], 0.5), null);
});

test("open-loop runner reports offered, achieved, status, latency, and scheduling lag by route", async t => {
  let seen = 0;
  const server = createServer((request, response) => {
    seen++;
    response.statusCode = request.url === "/bad" ? 503 : 200;
    response.end("ok");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  const report = await runProfile({ name: "local-test", seed: 8, routes: [
    { name: "health", method: "GET", path: "/health", ratePerSecond: 3, durationSeconds: 1, maxRequests: 3, maxScheduledRequests: 3, maxInFlight: 2, timeoutMs: 1000 },
    { name: "fault", method: "GET", path: "/bad", ratePerSecond: 1, durationSeconds: 1, maxRequests: 1, maxScheduledRequests: 1, maxInFlight: 1, timeoutMs: 1000 },
  ] }, { baseUrl: `http://127.0.0.1:${address.port}` });
  assert.equal(seen, 4);
  assert.equal(report.routes.health.offered, 3);
  assert.equal(report.routes.health.achieved, 3);
  assert.equal(report.routes.health.statuses[200], 3);
  assert.equal(report.routes.fault.statuses[503], 1);
  assert.equal(report.routes.fault.errors, 1);
  assert.equal(report.target, `http://127.0.0.1:${address.port}`);
});

test("retry attempts are counted separately from offered logical requests", async t => {
  let calls = 0;
  const server = createServer((_request, response) => {
    calls++;
    response.statusCode = calls === 1 ? 503 : 200;
    response.end("retry fixture");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  const report = await runProfile({ name: "retry-test", seed: 3, routes: [
    { name: "write", method: "POST", path: "/write", body: { id: "fixture" }, ratePerSecond: 1, durationSeconds: 1, maxRequests: 1, maxScheduledRequests: 1, maxInFlight: 1, timeoutMs: 1000, retryStatuses: [503], maxRetries: 1 },
  ] }, { baseUrl: `http://127.0.0.1:${address.port}` });
  const route = report.routes.write;
  assert.equal(route.offered, 1);
  assert.equal(route.achieved, 2);
  assert.equal(route.retries, 1);
  assert.equal(route.statuses[503], 1);
  assert.equal(route.statuses[200], 1);
});

