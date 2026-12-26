import { expect, test } from "@playwright/test";

const PREFIX_START = 0xdeadbeen << 36n;
const assignment = (start, end) => ({
  protocolVersion: 3, kind: "assigned-interval", jobId: "cpu-search", campaignId: "cpu-search", runId: "cpu-search",
  length: 16, interval: { startId: String(start), endId: String(end) }, lease: { generation: "1" },
  evaluator: { semanticsRevision: "4917-machine-v1", buildId: "playwright-test" },
});

// Runs the real worker, and cancels it at the first progress message if asked.
function runWorker(page, request, cancelOnProgress = false) {
  return page.evaluate(({ request, cancelOnProgress }) => new Promise((resolve, reject) => {
    const worker = new Worker("/evaluator-worker.js", { type: "module" });
    const progress = [];
    let cancelledAt;
    const finish = (settle, value) => { worker.terminate(); settle(value); };
    worker.onerror = event => finish(reject, new Error(event.message));
    worker.onmessage = ({ data }) => {
      if (data.type === "solve-progress") {
        progress.push(data);
        if (cancelOnProgress && cancelledAt === undefined) { cancelledAt = performance.now(); worker.postMessage({ type: "cancel" }); }
      } else if (data.type === "error") finish(reject, new Error(data.message));
      else finish(resolve, { ...data, progress, stoppedAfterMs: performance.now() - cancelledAt });
    };
    worker.postMessage({ type: "solve-unit", backend: "cpu", intensity: "high", remainingMs: null, deadlineEpochMs: null, ...request });
  }), { request, cancelOnProgress });
}

test("the CPU worker searches a million programs and reports the known best one", async ({ page }) => {
  await page.goto("/");
  const best = 16_045_690_916_696_761_880n;
  const count = 1_000_000n;
  const { type, result, backendUsed, progress } = await runWorker(page, { assignment: assignment(best - 500_000n, best + 500_000n) });
  expect(type).toBe("solve-result");
  expect(backendUsed).toBe("cpu");
  expect(Object.values(result.outcomes).reduce((sum, value) => sum + BigInt(value), 0n)).toBe(count);
  expect(result.winnersByLength["16"]).toEqual({ bestScore: "178", winners: [{ id: String(best) }] });
  expect(progress.at(-1)).toMatchObject({ completed: String(count), total: String(count) });
});

test("the CPU worker stops promptly in the middle of a full range", async ({ page }) => {
  await page.goto("/");
  const full = { assignment: assignment(PREFIX_START, PREFIX_START + (1n << 36n)) };
  const cancelled = await runWorker(page, full, true);
  expect(cancelled.type).toBe("solve-cancelled");
  expect(cancelled.result).toBeUndefined();
  expect(cancelled.stoppedAfterMs).toBeLessThan(2_000);
  expect((await runWorker(page, { ...full, remainingMs: 300 })).type).toBe("solve-time-expired");
});
