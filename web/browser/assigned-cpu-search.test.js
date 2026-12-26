import test from "node:test";
import assert from "node:assert/strict";
import { CPU_PROGRESS_INTERVAL_MS, CPU_SLICE_MS, STEP_CANDIDATES, assignedCpuRange, searchAssignedRange } from "./assigned-cpu-search.js";

const interval = (start, end, length = 16) => ({ length, interval: { startId: String(start), endId: String(end) } });

test("an assignment becomes a prefix and suffix range", () => {
  assert.deepEqual(assignedCpuRange(interval(0xdeadbee_0_0000_0005n, 0xdeadbee_0_0000_0009n)),
    { prefix: 0xdeadbee, suffixStart: 5n, suffixCount: 4n });
  assert.deepEqual(assignedCpuRange(interval(0xfffffffn << 36n, 1n << 64n)),
    { prefix: 0xfffffff, suffixStart: 0n, suffixCount: 1n << 36n });
  for (const [start, end, length] of [[5n, 5n], [-1n, 5n], [0n, (1n << 64n) + 1n], [0n, (1n << 36n) + 1n], [0n, 4n, 15]])
    assert.throws(() => assignedCpuRange(interval(start, end, length)), RangeError);
});

const STEPS_TOTAL = 2000n * BigInt(STEP_CANDIDATES);

// Stands in for the WASM module: every advance takes `stepMs` on a fake clock.
function fakeModule({ steps, stepMs }) {
  const clock = { now: 0 };
  const calls = { advance: 0, freed: 0, destroyed: 0 };
  return { clock, calls, Module: {
    HEAPU8: new Uint8Array(new ArrayBuffer(256)),
    _malloc: () => 64,
    _free: () => { calls.freed++; },
    _i4917_range_create: () => 1,
    _i4917_range_advance(_search, budget) { calls.advance++; clock.now += stepMs; this.budget = budget; return calls.advance >= steps; },
    _i4917_range_progress(_search, output) {
      const words = new Uint32Array(this.HEAPU8.buffer, output, 10);
      words.fill(0);
      words[0] = words[2] = calls.advance * this.budget;
    },
    _i4917_range_winners(_search, _length, output) { new Uint32Array(this.HEAPU8.buffer, output, 3).fill(0); return 0; },
    _i4917_range_destroy: () => { calls.destroyed++; },
  } };
}

test("slices are timed, so a slow device yields as often as a fast one", async () => {
  for (const intensity of ["low", "balanced", "high"]) {
    for (const stepMs of [0.1, 5]) {
      const { Module, clock, calls } = fakeModule({ steps: 2000, stepMs });
      const progress = [];
      let sliceStart = 0, longest = 0;
      const result = await searchAssignedRange(Module, interval(0n, STEPS_TOTAL), {
        intensity, stopCheck: () => null, now: () => clock.now,
        onProgress: (completed, total) => progress.push([clock.now, completed, total]),
        yieldToWorker: async () => { longest = Math.max(longest, clock.now - sliceStart); sliceStart = clock.now; },
      });
      assert.ok(longest >= CPU_SLICE_MS[intensity] - 1e-6 && longest <= CPU_SLICE_MS[intensity] + stepMs + 1e-6, `${longest}`);
      assert.equal(result.halted, STEPS_TOTAL);
      assert.deepEqual(progress.at(-1).slice(1), [STEPS_TOTAL, STEPS_TOTAL], "completion is always reported");
      assert.ok(progress.slice(1, -1).every(([time], index) => time - progress[index][0] >= CPU_PROGRESS_INTERVAL_MS));
      assert.deepEqual([calls.freed, calls.destroyed], [1, 1]);
    }
  }
});

test("a stopped or failed search returns no result and frees its memory", async () => {
  for (const reason of ["cancelled", "expired"]) {
    const { Module, clock, calls } = fakeModule({ steps: Infinity, stepMs: 10 });
    const options = { intensity: "high", now: () => clock.now, onProgress() {}, yieldToWorker: async () => {} };
    assert.deepEqual(await searchAssignedRange(Module, interval(0n, 1n << 36n),
      { ...options, stopCheck: () => clock.now >= 500 ? reason : null }), { stopped: reason });
    assert.ok(clock.now <= 500 + CPU_SLICE_MS.high);
    assert.deepEqual([calls.freed, calls.destroyed], [1, 1]);
  }
  const { Module, clock, calls } = fakeModule({ steps: 1, stepMs: 1 });
  await assert.rejects(searchAssignedRange(Module, interval(0n, 5000n),
    { stopCheck: () => null, now: () => clock.now, onProgress() {} }), new RegExp(`counted ${STEP_CANDIDATES} of 5000`));
  assert.deepEqual([calls.freed, calls.destroyed], [1, 1]);
});
