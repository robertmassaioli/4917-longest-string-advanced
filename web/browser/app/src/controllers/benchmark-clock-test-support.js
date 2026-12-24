/**
 * Speed tests time each backend with performance.now(), but fake workers reply
 * at once while claiming to have worked for several seconds. This moves the
 * clock forward by the time each reply claims, so results match the claim and
 * a 30-second measurement finishes immediately.
 */
export function createBenchmarkClock(t) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  return {
    wrap: WorkerImpl => class extends WorkerImpl {
      #startedAt = 0;
      #handler;
      postMessage(message) {
        this.#startedAt = now;
        super.postMessage(message);
      }
      get onmessage() { return this.#handler; }
      set onmessage(handler) {
        this.#handler = event => {
          const { data } = event;
          const seconds = data.result?.elapsedSeconds ?? data.benchmarkElapsedSeconds ?? data.elapsedSeconds ?? 0;
          // Parallel workers overlap, so each one counts from its own start.
          now = Math.max(now, this.#startedAt + seconds * 1000);
          handler(event);
        };
      }
    },
  };
}
