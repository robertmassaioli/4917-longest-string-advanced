export const CANDIDATE_RANGE_SIZE = 68_719_476_736;
export const DEFAULT_CANDIDATE_RANGE_LEASE_MS = 24 * 60 * 60 * 1000;
export const MAX_CANDIDATE_BATCH_SIZE = 10;

function validPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function fastestMeasuredBackend(speedTest) {
  const candidates = [
    { backend: "cpu", label: "WASM CPU (one worker)", rate: speedTest?.cpu?.rate, cpuWorkers: 1 },
    { backend: "cpu", label: `WASM CPU (${speedTest?.cpuWorkers ?? 1} workers)`, rate: speedTest?.cpuMulticore?.rate,
      cpuWorkers: speedTest?.cpuWorkers ?? 1 },
    { backend: "gpu", label: "WebGPU", rate: speedTest?.gpu?.rate },
  ].filter(candidate => validPositiveInteger(candidate.rate));
  candidates.sort((left, right) => right.rate - left.rate);
  return candidates[0] ?? null;
}

/** Plans the largest sequential batch that stays within the lease, run and UI limits. */
export function planCandidateBatch({ speedTest, leaseDurationMs = DEFAULT_CANDIDATE_RANGE_LEASE_MS,
  configuredMaximum = MAX_CANDIDATE_BATCH_SIZE, remainingRanges = Infinity, remainingTimeMs = Infinity,
  maximumBatchSize = MAX_CANDIDATE_BATCH_SIZE } = {}) {
  const fastest = fastestMeasuredBackend(speedTest);
  const maxRequested = Number.isSafeInteger(configuredMaximum) && configuredMaximum > 0
    ? Math.min(configuredMaximum, MAX_CANDIDATE_BATCH_SIZE) : 1;
  const serverMaximum = Number.isSafeInteger(maximumBatchSize) && maximumBatchSize > 0
    ? Math.min(maximumBatchSize, MAX_CANDIDATE_BATCH_SIZE) : MAX_CANDIDATE_BATCH_SIZE;
  const timePerRangeMs = fastest ? CANDIDATE_RANGE_SIZE * 1000 / fastest.rate : Infinity;
  const leaseSafeRanges = fastest && validPositiveInteger(leaseDurationMs)
    ? Math.floor(leaseDurationMs / 2 / timePerRangeMs) : 0;
  const timeSafeRanges = fastest && Number.isFinite(remainingTimeMs)
    ? Math.max(0, Math.floor(remainingTimeMs / timePerRangeMs)) : Infinity;
  const availableRanges = Number.isSafeInteger(remainingRanges) && remainingRanges >= 0 ? remainingRanges : Infinity;
  const batchSize = fastest
    ? Math.max(0, Math.min(serverMaximum, maxRequested, leaseSafeRanges, timeSafeRanges, availableRanges))
    : 0;
  const reasons = [];
  if (!fastest) reasons.push("no-usable-speed-test");
  if (leaseSafeRanges <= batchSize) reasons.push("lease-window");
  if (timeSafeRanges <= batchSize && Number.isFinite(remainingTimeMs)) reasons.push("remaining-time");
  if (availableRanges <= batchSize && Number.isFinite(availableRanges)) reasons.push("remaining-ranges");
  if (maxRequested <= batchSize) reasons.push("configured-maximum");
  if (serverMaximum <= batchSize) reasons.push("server-maximum");
  return {
    fastest, batchSize, timePerRangeMs, estimatedBatchTimeMs: fastest ? batchSize * timePerRangeMs : null,
    leaseDurationMs, leaseSafetyWindowMs: leaseDurationMs / 2, remainingTimeMs,
    remainingRanges: availableRanges, configuredMaximum: maxRequested, reasons,
  };
}
