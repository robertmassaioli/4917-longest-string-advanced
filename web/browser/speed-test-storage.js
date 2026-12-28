// Older results are ignored because their speeds are wrong for real runs:
// v1 timed short programs, v2 timed a CPU search about 500 times slower, v4 timed
// one place that was much slower than average for WebGPU and saved live multicore
// speeds many times too high, and v5 timed a WebGPU search about 3 times slower.
export const LAST_SPEED_TEST_STORAGE_KEY = "p18-last-speed-test-v6";
export const LAST_DEVICE_CHECK_STORAGE_KEY = "p18-last-device-check-v1";

function isBackendResult(value) {
  if (value === null || value === undefined) return true;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  if (value.rate !== undefined && (!Number.isFinite(value.rate) || value.rate < 0)) return false;
  if (value.elapsedSeconds !== undefined && (!Number.isFinite(value.elapsedSeconds) || value.elapsedSeconds < 0)) return false;
  if (value.history !== undefined && (!Array.isArray(value.history) || value.history.length > 301 ||
    !value.history.every(point => point && Number.isFinite(point.elapsedSeconds) && point.elapsedSeconds >= 0 &&
      Number.isFinite(point.candidatesPerSecond) && point.candidatesPerSecond >= 0))) return false;
  return true;
}

export function isSuccessfulSpeedTestResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result) ||
    !["gpu", "cpu"].includes(result.recommendedBackend) ||
    !Number.isInteger(result.cpuWorkers) || result.cpuWorkers < 1 || result.cpuWorkers > 8 ||
    !isBackendResult(result.gpu) || !isBackendResult(result.cpu) || !isBackendResult(result.cpuMulticore)) return false;
  const winner = result.recommendedBackend === "gpu" ? result.gpu
    : result.fastestCpuBackend === "cpu-multicore" ? result.cpuMulticore : result.cpu;
  return Number.isFinite(winner?.rate) && winner.rate > 0;
}

export function loadLastSpeedTest(storage) {
  try {
    const source = storage ?? globalThis.localStorage;
    const value = JSON.parse(source?.getItem(LAST_SPEED_TEST_STORAGE_KEY) ?? "null");
    return isSuccessfulSpeedTestResult(value) ? value : null;
  } catch {
    return null;
  }
}

export function saveLastSpeedTest(result, storage) {
  if (!isSuccessfulSpeedTestResult(result)) return false;
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return false;
    const stored = { ...result, savedAt: Date.now() };
    target.setItem(LAST_SPEED_TEST_STORAGE_KEY, JSON.stringify(stored));
    return stored;
  } catch {
    return false;
  }
}

export function isDeviceCheckResult(value) {
  const validEvaluator = evaluator => evaluator && typeof evaluator === "object" && !Array.isArray(evaluator) &&
    typeof evaluator.available === "boolean" &&
    (evaluator.reason === undefined || typeof evaluator.reason === "string") &&
    (evaluator.diagnostic === undefined || typeof evaluator.diagnostic === "string");
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    validEvaluator(value.cpu) && validEvaluator(value.gpu) &&
    (value.environmentNotice === undefined || typeof value.environmentNotice === "string");
}

export function loadLastDeviceCheck(storage) {
  try {
    const source = storage ?? globalThis.localStorage;
    const value = JSON.parse(source?.getItem(LAST_DEVICE_CHECK_STORAGE_KEY) ?? "null");
    return isDeviceCheckResult(value) ? value : null;
  } catch {
    return null;
  }
}

export function saveLastDeviceCheck(result, storage) {
  if (!isDeviceCheckResult(result)) return false;
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return false;
    const stored = { ...result, checkedAt: Date.now() };
    target.setItem(LAST_DEVICE_CHECK_STORAGE_KEY, JSON.stringify(stored));
    return stored;
  } catch {
    return false;
  }
}
