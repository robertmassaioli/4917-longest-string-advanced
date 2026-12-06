import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserLeaseRenewalController } from "./lease-renewal-controller.js";

const identity = { runId: "run-1", jobId: "job-2", generation: "gen-3", token: "secret" };

function harness({ deadlineEpochMs = 100_000, intervalMs = 100, fetchImpl } = {}) {
  let time = 0;
  let nextTimer = 1;
  const timers = new Map();
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  const calls = [];
  const fetch = fetchImpl ?? (async () => ({ status: "renewed" }));
  const options = {
    identity, intervalMs, deadlineEpochMs, storage,
    now: () => time,
    setTimer(callback, delay) { const id = nextTimer++; timers.set(id, { callback, at: time + delay }); return id; },
    clearTimer(id) { timers.delete(id); },
    renew: async payload => {
      calls.push(payload);
      return fetch({ method: "POST", body: JSON.stringify(payload) });
    },
  };
  async function advance(ms) {
    const target = time + ms;
    while (true) {
      const due = [...timers.entries()].filter(([, item]) => item.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, item] = due;
      timers.delete(id);
      time = item.at;
      await item.callback();
      await Promise.resolve();
    }
    time = target;
  }
  return { options, calls, values, timers, advance, setTime(value) { time = value; } };
}

test("does not renew until explicitly started and reuses a request ID after a lost response", async () => {
  let fail = true;
  const h = harness({ fetchImpl: async request => {
    const body = JSON.parse(request.body);
    if (fail) { fail = false; throw new Error("response lost"); }
    return { status: "renewed", body };
  } });
  const controller = createBrowserLeaseRenewalController(h.options);
  await h.advance(1000);
  assert.equal(h.calls.length, 0);
  controller.start();
  await h.advance(0);
  assert.ok([...h.values.keys()].every(key => !key.includes(identity.token)));
  await h.advance(100);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].requestId, h.calls[1].requestId);
  assert.equal(h.values.size, 0);
  assert.notEqual(h.calls[1].requestId, undefined);
});

test("keeps the request ID in storage across reload and starts only on explicit activation", async () => {
  const h = harness({ fetchImpl: async () => { throw new Error("offline"); } });
  let controller = createBrowserLeaseRenewalController(h.options);
  controller.start();
  await h.advance(0);
  const savedId = h.calls[0].requestId;
  controller.teardown();
  controller = createBrowserLeaseRenewalController(h.options);
  assert.equal(h.calls.length, 1);
  assert.equal(controller.requestId, savedId);
  controller.start();
  await h.advance(0);
  assert.equal(h.calls[1].requestId, savedId);
});

test("pause, stop, completion, teardown, and deadline prevent later renewals", async () => {
  for (const action of ["pause", "stop", "complete", "teardown"]) {
    const h = harness();
    const controller = createBrowserLeaseRenewalController(h.options);
    controller.start();
    await h.advance(0);
    controller[action]();
    await h.advance(1000);
    assert.equal(h.calls.length, 1, action);
    if (action === "pause") continue;
    controller.start();
    await h.advance(1000);
    assert.equal(h.calls.length, 1, `${action} must not restart implicitly`);
  }
  const h = harness({ deadlineEpochMs: 50 });
  const controller = createBrowserLeaseRenewalController(h.options);
  controller.start();
  await h.advance(0);
  await h.advance(100);
  assert.equal(h.calls.length, 1);
  assert.equal(controller.active, false);
  controller.start();
  await h.advance(100);
  assert.equal(h.calls.length, 1);
});

test("confirmed lease loss stops renewal and invokes cancellation without completing work", async () => {
  let cancellations = 0;
  const h = harness({ fetchImpl: async () => ({ status: "lease_lost" }) });
  const controller = createBrowserLeaseRenewalController({ ...h.options, onLeaseLost: () => cancellations++ });
  controller.start();
  await h.advance(0);
  await h.advance(1000);
  assert.equal(cancellations, 1);
  assert.equal(h.calls.length, 1);
  assert.equal(controller.active, false);
});

test("server terminal outcomes are not treated as successful lease renewals", async () => {
  for (const status of ["paused", "stopped", "expired", "stale"]) {
    let cancellations = 0;
    const h = harness({ fetchImpl: async () => ({ status }) });
    const controller = createBrowserLeaseRenewalController({ ...h.options, onLeaseLost: () => cancellations++ });
    controller.start();
    await h.advance(0);
    await h.advance(1000);
    assert.equal(cancellations, 1, status);
    assert.equal(h.calls.length, 1, status);
    assert.equal(controller.active, false, status);
  }
});

test("an in-flight renewal that resolves after pause does not schedule another timer", async () => {
  let resolveFetch;
  const h = harness({ fetchImpl: () => new Promise(resolve => { resolveFetch = resolve; }) });
  const controller = createBrowserLeaseRenewalController(h.options);
  controller.start();
  const pending = h.advance(0);
  controller.pause();
  resolveFetch({ status: "renewed" });
  await pending;
  assert.equal(h.timers.size, 0);
});
