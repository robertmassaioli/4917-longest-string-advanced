export const ASSIGNED_CPU_PROGRESS_INTERVAL_MS = 200;
export const ASSIGNED_CPU_YIELD_INTERVAL_MS = 100;
export const ASSIGNED_CPU_YIELD_CANDIDATES = 128;

export function shouldReportAssignedCpuProgress(completed, total, now, lastProgressAt) {
  return completed >= total || now - lastProgressAt >= ASSIGNED_CPU_PROGRESS_INTERVAL_MS;
}

export function shouldYieldAssignedCpu(completed, total, now, lastYieldAt) {
  return completed >= total
    || completed % BigInt(ASSIGNED_CPU_YIELD_CANDIDATES) === 0n
    || now - lastYieldAt >= ASSIGNED_CPU_YIELD_INTERVAL_MS;
}
