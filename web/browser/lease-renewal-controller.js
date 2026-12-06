const DEFAULT_INTERVAL_MS = 10_000;

function stableKey(identity) {
  const { runId, jobId, generation, token } = identity ?? {};
  if (![runId, jobId, generation, token].every(value => typeof value === "string" && value.length > 0))
    throw new TypeError("Lease identity requires runId, jobId, generation, and token strings");
  // The token authenticates renewal requests, so never copy it into localStorage keys.
  return `lease-renewal:${JSON.stringify([runId, jobId, generation])}`;
}

function createRequestId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Create an opt-in browser lease renewal controller. A renewal request ID is
 * kept until a response confirms the heartbeat, so a lost response can safely
 * be retried with the same identity and request ID.
 */
export function createBrowserLeaseRenewalController({
  identity,
  renew,
  onLeaseLost = () => {},
  isLeaseLost = response => response?.status !== "renewed",
  intervalMs = DEFAULT_INTERVAL_MS,
  deadlineEpochMs = Infinity,
  storage = globalThis.localStorage,
  now = () => Date.now(),
  setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
  clearTimer = timer => globalThis.clearTimeout(timer),
  makeRequestId = createRequestId,
}) {
  if (typeof renew !== "function") throw new TypeError("renew must be a function");
  if (typeof onLeaseLost !== "function" || typeof isLeaseLost !== "function") throw new TypeError("Callbacks must be functions");
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new RangeError("intervalMs must be positive");
  const key = stableKey(identity);
  let requestId = storage?.getItem(key) || null;
  let timer = null;
  let active = false;
  let inFlight = false;
  let terminal = false;
  let disposed = false;

  const clearScheduled = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const schedule = delay => {
    clearScheduled();
    if (active && !terminal && !disposed) timer = setTimer(tick, delay);
  };
  const stop = () => { active = false; clearScheduled(); };
  const expireIfNeeded = () => {
    if (now() < deadlineEpochMs) return false;
    stop();
    terminal = true;
    return true;
  };
  async function tick() {
    timer = null;
    if (!active || terminal || disposed || expireIfNeeded() || inFlight) return;
    inFlight = true;
    if (!requestId) {
      requestId = makeRequestId();
      storage?.setItem(key, requestId);
    }
    try {
      const response = await renew({ ...identity, requestId });
      if (disposed || terminal) return;
      if (isLeaseLost(response)) {
        stop();
        terminal = true;
        onLeaseLost(response);
        return;
      }
      // Any non-loss response is an acknowledgement. Rotate only now; failures
      // and thrown network errors preserve the ID for an idempotent retry.
      requestId = null;
      storage?.removeItem(key);
    } catch {
      // A timeout or disconnected browser may have lost the response. Keep ID.
    } finally {
      inFlight = false;
      if (active && !terminal && !disposed) {
        if (expireIfNeeded()) return;
        schedule(intervalMs);
      }
    }
  }
  return Object.freeze({
    start() {
      if (disposed || terminal || active) return;
      if (expireIfNeeded()) return;
      active = true;
      schedule(0);
    },
    pause: stop,
    stop() { stop(); terminal = true; },
    complete() { stop(); terminal = true; },
    teardown() { stop(); disposed = true; },
    get active() { return active; },
    get requestId() { return requestId; },
  });
}
