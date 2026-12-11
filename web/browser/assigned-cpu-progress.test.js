import test from 'node:test';
import assert from 'node:assert/strict';
import { ASSIGNED_CPU_PROGRESS_INTERVAL_MS, ASSIGNED_CPU_YIELD_CANDIDATES,
  ASSIGNED_CPU_YIELD_INTERVAL_MS, shouldReportAssignedCpuProgress, shouldYieldAssignedCpu } from './assigned-cpu-progress.js';

test('assigned CPU progress is time-throttled and always reported on completion', () => {
  const total = 10_000n;
  assert.equal(shouldReportAssignedCpuProgress(20n, total, ASSIGNED_CPU_PROGRESS_INTERVAL_MS - 1, 0), false);
  assert.equal(shouldReportAssignedCpuProgress(20n, total, ASSIGNED_CPU_PROGRESS_INTERVAL_MS, 0), true);
  assert.equal(shouldReportAssignedCpuProgress(total, total, 1, 0), true);
});

test('assigned CPU yields on a bounded count or elapsed time for cancellation responsiveness', () => {
  const total = 1_000_000n;
  assert.equal(shouldYieldAssignedCpu(1n, total, ASSIGNED_CPU_YIELD_INTERVAL_MS - 1, 0), false);
  assert.equal(shouldYieldAssignedCpu(BigInt(ASSIGNED_CPU_YIELD_CANDIDATES), total, 1, 0), true);
  assert.equal(shouldYieldAssignedCpu(1n, total, ASSIGNED_CPU_YIELD_INTERVAL_MS, 0), true);
  assert.equal(shouldYieldAssignedCpu(total, total, 1, 0), true);
});

test('assigned CPU cadence keeps candidate counts exact above Number safe integer range', () => {
  const completed = (1n << 63n) + 128n;
  assert.equal(shouldYieldAssignedCpu(completed, 1n << 64n, 1, 0), true);
  assert.equal(shouldReportAssignedCpuProgress(completed, 1n << 64n, 200, 0), true);
});
