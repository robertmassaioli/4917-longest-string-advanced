import { CampaignListResponse } from "../../../protobuf-api.js";
import { assignmentToWire, createRunApi } from "../../../run-api.js";
import { FIXED_CANDIDATE_RANGE_SIZE } from "../../../run-configuration.js";
import { readSavedRunConfiguration, saveRunConfiguration } from "../../../run-configuration-storage.js";
import { planCandidateBatch, DEFAULT_BATCH_PROCESSING_WINDOW_MS, DEFAULT_CANDIDATE_RANGE_LEASE_MS } from "../../../candidate-batch-planner.js";
import { resolveCpuWorkerCount, partitionCandidateInterval, mergeUnitResults } from "../../../cpu-worker-pool.js";
import { prefixReplayFreeSuffixNibbles } from "../../../prefix-replay-pool.js";
import { isWithinLocalSchedule } from "../../../run-schedule.js";
import { getPendingUploads, putPendingUpload, deletePendingUploads, receiptMatchesPayload } from "../../../upload-queue.js";
import { loadLastSpeedTest } from "../../../speed-test-storage.js";

const RUN_STORAGE_KEY = "p18-browser-solve-run-v3";
const LEGACY_RUN_KEYS = ["p18-demo-length-2-run-v2"];
const DEFAULT_MESSAGE = "Ready. Review your saved run configuration, then start.";

function readRun(storage) {
  try {
    const current = JSON.parse(storage?.getItem(RUN_STORAGE_KEY) ?? "null");
    if (current) return current;
    for (const key of LEGACY_RUN_KEYS) {
      const legacy = storage?.getItem(key);
      if (legacy) {
        const saved = JSON.parse(legacy);
        storage?.setItem(RUN_STORAGE_KEY, JSON.stringify(saved));
        return saved;
      }
    }
  } catch {}
  return null;
}

function safeLocalStorage() {
  try { return globalThis.localStorage; } catch { return undefined; }
}

export function createRunController({ fetchImpl = fetch, WorkerImpl = globalThis.Worker, storage = safeLocalStorage(),
  navigatorImpl = globalThis.navigator, documentImpl = globalThis.document, now = () => Date.now(),
  monotonicNow = () => globalThis.performance?.now?.() ?? now(), timers = globalThis,
  apiImpl = createRunApi({ fetchImpl }), uuid = () => globalThis.crypto.randomUUID(),
  uploadQueue = { getPendingUploads, putPendingUpload, deletePendingUploads, receiptMatchesPayload },
  getSpeedTest = () => loadLastSpeedTest(), runPreflight } = {}) {
  const api = apiImpl;
  let snapshot = { available: false, state: "idle", message: DEFAULT_MESSAGE, technicalMessage: DEFAULT_MESSAGE,
    uploadMessage: "No pending candidate-range upload.", backendMessage: "Automatic tries WebGPU first, then falls back to the configured WASM CPU workers.",
    progress: null, campaigns: [], campaignState: "loading", runInfo: null, accountState: "loading",
    running: false, scheduled: false, canPause: false, canResume: false, canStop: false, canSwitchToCpu: false };
  const listeners = new Set();
  const workers = new Set();
  let disposed = false;
  let running = false;
  let pauseRequested = false;
  let stopRequested = false;
  let scheduledConfig = null;
  let scheduleTimer = null;
  let uploadPromise = null;
  let deadlineMono = null;
  let completedLocal = 0n;

  const publish = patch => {
    if (disposed) return;
    snapshot = { ...snapshot, ...patch };
    snapshot = { ...snapshot, available: Boolean(snapshot.running || snapshot.scheduled || ["starting", "waiting", "running", "paused", "stopping"].includes(snapshot.state)),
      canPause: Boolean(snapshot.running || ["starting", "active", "waiting", "running"].includes(snapshot.state)),
      canResume: Boolean(snapshot.accountState === "signed-in" && !snapshot.running && ["paused", "failed"].includes(snapshot.state)),
      canStop: Boolean(snapshot.running || snapshot.scheduled || ["created", "active", "starting", "waiting", "running", "paused", "failed"].includes(snapshot.state)),
      canSwitchToCpu: Boolean(snapshot.state === "paused" && snapshot.runInfo?.backend === "gpu") };
    for (const listener of listeners) listener();
  };
  const saveRun = () => { try { storage?.setItem(RUN_STORAGE_KEY, JSON.stringify(snapshot.runInfo)); } catch {} };
  const requireSignedIn = () => {
    if (snapshot.accountState !== "signed-in") throw new Error("Sign in before requesting a candidate range.");
  };
  const getRunTimeRemaining = () => {
    const expires = snapshot.runInfo?.expiresAt ? Date.parse(snapshot.runInfo.expiresAt) : Infinity;
    if (!Number.isFinite(expires)) return Infinity;
    const wall = expires - now();
    const monotonic = deadlineMono === null ? wall : deadlineMono - monotonicNow();
    return Math.floor(Math.min(wall, monotonic));
  };
  const isAtLimit = () => {
    const run = snapshot.runInfo;
    if (!run) return false;
    if (Number.isFinite(getRunTimeRemaining()) && getRunTimeRemaining() <= 0) return true;
    if (run.allowance && BigInt(run.completedLocal ?? "0") / FIXED_CANDIDATE_RANGE_SIZE >= BigInt(run.allowance)) return true;
    return false;
  };
  const persistRun = () => { saveRun(); publish({ runInfo: snapshot.runInfo, state: snapshot.runInfo?.state ?? snapshot.state }); };
  const setMessage = message => publish({ message });
  const pauseForRetry = message => {
    if (snapshot.runInfo) { snapshot.runInfo.state = "paused"; saveRun(); }
    publish({ state: "paused", message });
  };

  function makePlan(config, speedTest = getSpeedTest(), server = { maxLeaseDurationMs: DEFAULT_CANDIDATE_RANGE_LEASE_MS }) {
    const elapsedRanges = BigInt(config?.completedLocal ?? "0") / FIXED_CANDIDATE_RANGE_SIZE;
    const remainingRanges = config?.allowance ? Number(BigInt(config.allowance) > elapsedRanges ? BigInt(config.allowance) - elapsedRanges : 0n) : Infinity;
    let remainingTimeMs = config?.expiresAt ? Math.max(0, Date.parse(config.expiresAt) - now()) : Infinity;
    if (config?.mode === "schedule" && config.schedule) {
      const at = new Date(now());
      if (!isWithinLocalSchedule(at, config.schedule)) remainingTimeMs = 0;
      else {
        const toMinute = 60_000 - (at.getSeconds() * 1000 + at.getMilliseconds());
        for (let minute = 0; minute < 24 * 60; minute++) {
          const offset = toMinute + minute * 60_000;
          if (!isWithinLocalSchedule(new Date(at.getTime() + offset), config.schedule)) { remainingTimeMs = Math.min(remainingTimeMs, offset); break; }
        }
      }
    }
    return planCandidateBatch({ speedTest, backend: config?.backend ?? "auto",
      leaseDurationMs: server.maxLeaseDurationMs || DEFAULT_CANDIDATE_RANGE_LEASE_MS,
      configuredMaximum: Number(readSavedRunConfiguration(storage)?.requestedRanges ?? 5), remainingRanges,
      remainingTimeMs });
  }

  async function refreshStatus() {
    const run = snapshot.runInfo;
    if (!run?.campaignId) return null;
    const status = await api.request(`/api/v1/campaigns/${encodeURIComponent(run.campaignId)}`, undefined, "GET");
    const completed = BigInt(run.completedLocal ?? "0");
    const received = BigInt(status.submittedCandidates ?? "0");
    const receipts = Array.isArray(status.receipts) ? status.receipts : [];
    const pendingValidation = receipts.filter(receipt => receipt.validation === "pending").length;
    publish({ technicalMessage: [`Campaign ${run.campaignId} — ${run.state ?? "active"}`,
      run.expiresAt ? `Client stop time (UTC): ${run.expiresAt}` : null,
      `Completed locally: ${completed}`, `Received: ${received}`,
      `Pending validation in loaded receipts: ${pendingValidation}`,
      `Outstanding leases: ${status.outstandingCandidates}`, `Receipts shown: ${receipts.length}`].filter(Boolean).join("\n") });
    return status;
  }

  async function deliverUploads() {
    if (uploadPromise) return uploadPromise;
    uploadPromise = (async () => {
      let records;
      try {
        const pending = await uploadQueue.getPendingUploads();
        records = readSavedRunConfiguration(storage)?.sendResultsImmediately ? pending?.slice(0, 1) : pending;
        if (!records?.length) { publish({ uploadMessage: "No pending candidate-range upload." }); return true; }
        if (navigatorImpl?.onLine === false) {
          publish({ uploadMessage: `${records.length} complete candidate range${records.length === 1 ? " is" : "s are"} safely queued; waiting for a connection.` });
          return false;
        }
        const campaignId = records[0].payload.assignment.campaignId;
        publish({ uploadMessage: `Uploading ${records.length} saved candidate-range result${records.length === 1 ? "" : "s"} in one batch request…` });
        const response = await api.request(`/api/v1/campaigns/${encodeURIComponent(campaignId)}/results:batch`, {
          submissions: records.map(record => ({ ...record.payload, assignment: assignmentToWire(record.payload.assignment) })),
        });
        if (!Array.isArray(response.outcomes) || response.outcomes.length !== records.length)
          throw new Error("Server acknowledgement did not include every saved result; evidence remains queued");
        const byId = new Map(response.outcomes.map(item => [item.submissionId, item]));
        const accepted = [];
        for (const record of records) {
          const outcome = byId.get(record.submissionId);
          if (!outcome) throw new Error("Server acknowledgement did not match a saved result; evidence remains queued");
          if (["accepted", "already_recorded"].includes(outcome.status)) {
            if (!uploadQueue.receiptMatchesPayload(outcome.receipt, record.payload))
              throw new Error(`Server acknowledgement did not match saved result ${record.submissionId}; evidence remains queued`);
            accepted.push(record.submissionId);
          } else publish({ uploadMessage: `Candidate range ${record.submissionId} was rejected (${outcome.errorCode || "unknown_error"}); its evidence remains stored locally.` });
        }
        if (accepted.length) await uploadQueue.deletePendingUploads(accepted);
        if (accepted.length === records.length) publish({ uploadMessage: `Durable server receipt recorded for ${accepted.length} candidate-range result${accepted.length === 1 ? "" : "s"}; validation is pending.` });
        await refreshStatus().catch(() => null);
        return accepted.length === records.length;
      } catch (error) {
        publish({ uploadMessage: `Upload remains queued locally${records?.length ? ` (${records.length} results)` : ""}; no new candidate range will be leased: ${error.message}` });
        return false;
      }
    })().finally(() => { uploadPromise = null; });
    return uploadPromise;
  }

  function updateProgress(assignment, completed, total, backend, phase = "searching", extra = {}) {
    const pending = (snapshot.runInfo?.pendingAssignments ?? []).filter(item => Date.parse(item.lease.expiresAt) > now()).length;
    const current = Boolean(snapshot.runInfo?.activeAssignment) && phase !== "complete";
    const prefix = assignment.prefix ?? (assignment.length === 16 ? (BigInt(assignment.interval.startId) >> 36n).toString(16).padStart(7, "0") : undefined);
    const rangeKey = `${assignment.runId ?? snapshot.runInfo?.runId}:${assignment.jobId}:${assignment.lease.generation}`;
    const previous = snapshot.progress?.rangeKey === rangeKey ? snapshot.progress.history ?? [] : [];
    const sample = { completed: String(completed), updatedAt: now() };
    const history = previous.at(-1)?.completed === sample.completed ? previous : [...previous, sample].slice(-60);
    publish({ progress: { rangeKey, history,
      prefix, allocatedRanges: Number(snapshot.runInfo?.activeBatchAllocated ?? (pending + Number(current))),
      rangesRemaining: pending + Number(current), completed: String(completed), total: String(total), backend, phase,
      updatedAt: now(), ...extra } });
  }

  function evaluate(assignment, backend, intensity, cpuWorkers, remainingMs, deadlineEpochMs) {
    if (backend === "prefix-replay-single" || backend === "prefix-replay-multicore") {
      const workerCount = backend === "prefix-replay-multicore" ? resolveCpuWorkerCount(cpuWorkers) : 1;
      return evaluatePrefixReplayPool(assignment, workerCount, remainingMs, deadlineEpochMs);
    }
    const workerCount = backend === "cpu" ? resolveCpuWorkerCount(cpuWorkers) : 1;
    if (workerCount === 1) return evaluateSingle(assignment, backend, intensity, remainingMs, deadlineEpochMs);
    return evaluateCpuPool(assignment, workerCount, intensity, remainingMs, deadlineEpochMs);
  }

  function createWorker() { return new WorkerImpl(new URL("../../../evaluator-worker.js", import.meta.url), { type: "module" }); }
  function evaluateSingle(assignment, backend, intensity, remainingMs, deadlineEpochMs) {
    const current = createWorker(); workers.add(current);
    return new Promise((resolve, reject) => {
      const finish = value => { workers.delete(current); current.terminate(); resolve(value); };
      current.onmessage = ({ data }) => {
        if (data.type === "solve-progress") updateProgress(assignment, data.completed, data.total, data.backend ?? backend,
          data.phase ?? "searching", { heartbeat: data.heartbeat === true, gpuCandidates: data.gpuCandidates,
            gpuFallbackCandidates: data.gpuFallbackCandidates });
        else if (data.type === "solve-result") {
          const total = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
          updateProgress(assignment, total, total, data.backend ?? backend, "complete");
          finish(data);
        } else if (data.type === "solve-cancelled") finish(null);
        else if (data.type === "solve-time-expired") finish({ expired: true });
        else if (data.type === "error") { workers.delete(current); current.terminate(); reject(new Error(data.message)); }
      };
      current.onerror = error => { workers.delete(current); current.terminate(); reject(new Error(error.message || "Evaluator worker failed")); };
      current.postMessage({ type: "solve-unit", assignment, remainingMs: Number.isFinite(remainingMs) ? remainingMs : null,
        deadlineEpochMs, backend, intensity });
    });
  }

  function evaluateCpuPool(assignment, workerCount, intensity, remainingMs, deadlineEpochMs) {
    const chunks = partitionCandidateInterval(assignment.interval.startId, assignment.interval.endId, workerCount);
    const partials = [];
    let completed = 0n;
    const total = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
    return new Promise((resolve, reject) => {
      let remaining = chunks.length;
      const finish = () => {
        for (const worker of [...workers]) { worker.postMessage({ type: "cancel" }); worker.terminate(); workers.delete(worker); }
      };
      chunks.forEach((interval, index) => {
        const current = createWorker(); workers.add(current);
        current.onmessage = ({ data }) => {
          if (data.type === "solve-progress") {
            const aggregate = completed + BigInt(data.completed ?? "0");
            updateProgress(assignment, aggregate, total, "cpu-multicore", "searching", { workerCount });
          } else if (data.type === "solve-result") {
            partials.push(data); completed += BigInt(interval.endId) - BigInt(interval.startId);
            workers.delete(current); current.terminate(); remaining--;
            updateProgress(assignment, completed, total, "cpu-multicore", remaining ? "searching" : "complete", { workerCount });
            if (!remaining) {
              try { resolve({ type: "solve-result", result: mergeUnitResults(assignment, partials), backendUsed: "cpu-multicore", cpuWorkers: workerCount }); }
              catch (error) { finish(); reject(error); }
            }
          } else if (data.type === "solve-cancelled") { finish(); resolve(null); }
          else if (data.type === "solve-time-expired") { finish(); resolve({ expired: true }); }
          else if (data.type === "error") { finish(); reject(new Error(data.message)); }
        };
        current.onerror = error => { finish(); reject(new Error(error.message || "CPU worker failed")); };
        current.postMessage({ type: "solve-unit", assignment: { ...assignment, interval }, poolProtocolVersion: 1,
          chunkId: index, remainingMs: Number.isFinite(remainingMs) ? remainingMs : null, deadlineEpochMs,
          backend: "cpu", intensity });
      });
    });
  }

  function evaluatePrefixReplayPool(assignment, workerCount, remainingMs, deadlineEpochMs) {
    const start = BigInt(assignment.interval.startId);
    const end = BigInt(assignment.interval.endId);
    const freeSuffixNibbles = prefixReplayFreeSuffixNibbles(workerCount);
    const blockSize = 1n << BigInt(4 * freeSuffixNibbles);
    const blockCount = (end - start) / blockSize;
    const prefixId = start >> 36n;
    const suffixStart = start & ((1n << 36n) - 1n);
    if (end <= start || (end - start) % blockSize !== 0n || suffixStart % blockSize !== 0n ||
        prefixId >= (1n << 28n) || ((end - 1n) >> 36n) !== prefixId || blockCount > BigInt(Number.MAX_SAFE_INTEGER))
      return Promise.reject(new Error("Candidate assignment is not aligned to prefix replay blocks"));
    const total = end - start;
    const partials = [];
    const inFlight = new Map();
    const pool = [];
    const blocksPerTask = 8n;
    let nextBlock = 0n;
    let completed = 0n;
    let settled = false;
    let expired = false;
    let deadlineTimer;
    const finish = (value, error = null) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer !== undefined) timers.clearTimeout(deadlineTimer);
      for (const current of pool) {
        workers.delete(current);
        current.terminate();
      }
      if (error) rejectPromise(error);
      else resolvePromise(value);
    };
    let resolvePromise;
    let rejectPromise;
    const promise = new Promise((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; });
    const hasStopped = () => pauseRequested || stopRequested || now() >= deadlineEpochMs;
    const finalizeIfIdle = () => {
      if (inFlight.size) return;
      if (hasStopped() || expired) { finish(expired || now() >= deadlineEpochMs ? { expired: true } : null); return; }
      if (nextBlock >= blockCount) {
        try { finish({ type: "solve-result", result: mergeUnitResults(assignment, partials),
          backendUsed: workerCount === 1 ? "prefix-replay-single" : "prefix-replay-multicore", cpuWorkers: workerCount }); }
        catch (error) { finish(null, error); }
      }
    };
    const dispatch = current => {
      if (settled || hasStopped() || nextBlock >= blockCount) { finalizeIfIdle(); return; }
      const taskStart = nextBlock;
      const taskEnd = taskStart + blocksPerTask < blockCount ? taskStart + blocksPerTask : blockCount;
      const intervalStart = start + taskStart * blockSize;
      const intervalEnd = start + taskEnd * blockSize;
      const interval = { startId: intervalStart.toString(), endId: intervalEnd.toString() };
      const taskId = `${assignment.jobId}-prefix-${taskStart}`;
      const blocks = [];
      for (let blockIndex = taskStart; blockIndex < taskEnd; blockIndex++) {
        const blockStart = suffixStart + blockIndex * blockSize;
        const blockIntervalStart = start + blockIndex * blockSize;
        blocks.push({ prefixId: prefixId.toString(), suffixStart: blockStart.toString(), freeSuffixNibbles,
          interval: { startId: blockIntervalStart.toString(), endId: (blockIntervalStart + blockSize).toString() } });
      }
      nextBlock = taskEnd;
      inFlight.set(current, { taskId, interval });
      current.postMessage({ type: "prefix-block-batch", taskId, assignment, blocks });
    };
    const onDeadline = () => { expired = true; finalizeIfIdle(); };
    if (Number.isFinite(deadlineEpochMs)) deadlineTimer = timers.setTimeout(onDeadline, Math.max(0, deadlineEpochMs - now()));
    try {
      const concurrency = Math.max(1, Math.min(workerCount, Number(blockCount)));
      for (let index = 0; index < concurrency; index++) {
        const current = new WorkerImpl(new URL("../../../prefix-replay-worker.js", import.meta.url), { type: "module" });
        pool.push(current); workers.add(current);
        current.onmessage = ({ data }) => {
          if (settled) return;
          const task = inFlight.get(current);
          if (data.error) { finish(null, new Error(data.error)); return; }
          if (!task || data.taskId !== task.taskId || data.partial?.chunkInterval?.startId !== task.interval.startId ||
              data.partial?.chunkInterval?.endId !== task.interval.endId) {
            finish(null, new Error("Prefix replay worker returned an incomplete or mismatched block")); return;
          }
          const represented = Object.values(data.partial.result?.outcomes ?? {})
            .reduce((sum, value) => sum + BigInt(value), 0n);
          if (represented !== BigInt(task.interval.endId) - BigInt(task.interval.startId)) {
            finish(null, new Error("Prefix replay worker did not account for its full block batch")); return;
          }
          inFlight.delete(current);
          partials.push(data.partial);
          completed += BigInt(task.interval.endId) - BigInt(task.interval.startId);
          updateProgress(assignment, completed, total, workerCount === 1 ? "prefix-replay-single" : "prefix-replay-multicore",
            "searching", { workerCount });
          if (!hasStopped() && nextBlock < blockCount) dispatch(current);
          else finalizeIfIdle();
        };
        current.onerror = event => { event.preventDefault?.(); finish(null, new Error(event.message || "Prefix replay worker failed")); };
        dispatch(current);
      }
    } catch (error) { finish(null, error); }
    return promise;
  }

  async function evaluateAssignment(assignment) {
    const run = snapshot.runInfo;
    const remaining = getRunTimeRemaining();
    const leaseDeadline = Date.parse(assignment.lease.expiresAt);
    const runDeadline = run.expiresAt ? Date.parse(run.expiresAt) : Infinity;
    const backend = run.backend ?? "auto";
    const runCpu = () => evaluate(assignment, "cpu", run.intensity ?? "balanced", run.cpuWorkers ?? "auto", remaining, Math.min(leaseDeadline, runDeadline));
    const runFastestCpu = () => {
      const speedTest = getSpeedTest();
      const backend = ["prefix-replay-single", "prefix-replay-multicore"].includes(speedTest?.fastestCpuBackend)
        ? speedTest.fastestCpuBackend : "cpu";
      const cpuWorkers = backend === "prefix-replay-single" ? "1" : speedTest?.cpuWorkers ?? run.cpuWorkers ?? "auto";
      return evaluate(assignment, backend, run.intensity ?? "balanced", cpuWorkers, remaining, Math.min(leaseDeadline, runDeadline));
    };
    if (backend === "prefix-replay-single" || backend === "prefix-replay-multicore")
      return evaluate(assignment, backend, run.intensity ?? "balanced", run.cpuWorkers ?? "auto", remaining, Math.min(leaseDeadline, runDeadline));
    if (backend === "cpu") return runCpu();
    try {
      return await evaluate(assignment, "gpu", run.intensity ?? "balanced", "1", remaining, Math.min(leaseDeadline, runDeadline));
    } catch (error) {
      if (backend === "gpu") throw error;
      const result = await runFastestCpu();
      return { ...result, fallbackReason: error.message };
    }
  }

  async function loop(config, preflight) {
    if (running || disposed) return;
    requireSignedIn();
    running = true; pauseRequested = false; stopRequested = false;
    let failed = false;
    if (snapshot.runInfo) { snapshot.runInfo.state = "active"; persistRun(); }
    publish({ running: true, state: "starting", message: "Starting your browser's search…" });
    try {
      if (!snapshot.runInfo) {
        if (!config) throw new Error("Run settings are missing. Return to Run setup and start again.");
        const speedTest = getSpeedTest();
        const serverConfig = await api.reservationConfig();
        let ready = preflight ?? { result: speedTest, plan: makePlan(config, speedTest, serverConfig) };
        if (!ready?.result?.recommendedBackend && !ready?.result?.fastestBackend) {
          if (runPreflight) ready = await runPreflight(config, serverConfig);
        }
        if (ready?.result && !ready.plan) ready = { ...ready, plan: makePlan(config, ready.result, serverConfig) };
        if (!ready?.result || !ready?.plan?.batchSize) throw new Error("The speed test could not find a usable evaluator or safe candidate-range batch.");
        const result = ready.result;
        if (config.backend === "auto") config.backend = result.recommendedBackend === "gpu" ? "auto" : result.recommendedBackend ?? "cpu";
        if (config.backend === "prefix-replay-single") config.cpuWorkers = "1";
        else if (config.backend === "prefix-replay-multicore") config.cpuWorkers = String(result.cpuWorkers ?? config.cpuWorkers ?? "auto");
        else if (config.backend !== "gpu") config.cpuWorkers = result.fastestCpuBackend === "cpu-multicore" ? String(result.cpuWorkers) : "1";
        config.requestedRanges = ready.plan.batchSize;
        config.batchUploadEligible = ready.plan.batchUploadEligible;
        const run = { runId: uuid(), ...config, state: "active", completedLocal: "0",
          expiresAt: config.deadlineAt ?? config.clientDeadlineAt ?? null };
        delete run.localDeadlineMono;
        snapshot.runInfo = run; completedLocal = 0n;
        deadlineMono = Number.isFinite(config.localDeadlineMono) ? config.localDeadlineMono : null;
        persistRun();
      }
      await refreshStatus().catch(() => null);
      if (!await deliverUploads()) { pauseForRetry("The saved result is waiting for a durable server receipt. Resume after the upload succeeds."); return; }
      while (!pauseRequested && !stopRequested && !disposed) {
        if (isAtLimit()) { setMessage("Run limit reached. No further candidate ranges will be requested."); break; }
        let assignment = snapshot.runInfo.activeAssignment;
        if (assignment && Date.parse(assignment.lease.expiresAt) <= now()) {
          delete snapshot.runInfo.activeAssignment; assignment = null; persistRun();
        }
        if (!assignment) assignment = snapshot.runInfo.pendingAssignments?.shift();
        if (!assignment) {
          const pending = await uploadQueue.getPendingUploads();
          if (pending?.length && !await deliverUploads()) break;
          const server = await api.reservationConfig();
          const plan = makePlan(snapshot.runInfo, getSpeedTest(), server);
          if (!plan.batchSize) throw new Error("No complete range fits the current run limits. Adjust your run settings or rerun the device speed check.");
          const requestId = snapshot.runInfo.activeRequestId ?? uuid();
          snapshot.runInfo.activeRequestId = requestId;
          snapshot.runInfo.activeRequestedRanges = plan.batchSize;
          saveRun();
          publish({ state: "waiting", message: "Requesting the next candidate range…" });
          const lease = await api.request(`/api/v1/campaigns/${encodeURIComponent(snapshot.runInfo.campaignId)}/leases`,
            { requestedRanges: plan.batchSize, requestId });
          if (pauseRequested || stopRequested) break;
          if (lease.status === "waiting") {
            setMessage("Waiting for an available candidate range…");
            await new Promise(resolve => timers.setTimeout(resolve, 250));
            continue;
          }
          if (lease.status === "exhausted") { snapshot.runInfo.state = "completed"; saveRun(); setMessage("The campaign has no more candidate ranges to allocate."); break; }
          if (lease.status !== "leased" || !lease.assignments?.length) throw new Error(`Run cannot lease work: ${lease.status}`);
          delete snapshot.runInfo.activeRequestId; delete snapshot.runInfo.activeRequestedRanges;
          snapshot.runInfo.pendingAssignments = lease.assignments.map(value => {
            const item = { ...value, runId: snapshot.runInfo.runId };
            if (item.campaignId !== snapshot.runInfo.campaignId || item.length !== 16 || !item.lease?.token ||
                !Number.isFinite(Date.parse(item.lease.expiresAt)) || !item.evaluator?.buildId || !item.evaluator?.semanticsRevision)
              throw new Error("Server returned an invalid candidate-range assignment.");
            const size = BigInt(item.interval?.endId ?? "0") - BigInt(item.interval?.startId ?? "0");
            if (size !== FIXED_CANDIDATE_RANGE_SIZE || BigInt(item.interval.startId) % FIXED_CANDIDATE_RANGE_SIZE !== 0n)
              throw new Error("Server returned a partial or misaligned candidate range.");
            return item;
          });
          snapshot.runInfo.activeBatchAllocated = snapshot.runInfo.pendingAssignments.length;
          snapshot.runInfo.activeBatchUploadEligible = plan.batchUploadEligible;
          snapshot.runInfo.activeBatchStartedAt = now();
          assignment = snapshot.runInfo.pendingAssignments.shift();
        }
        if (pauseRequested || stopRequested) break;
        const expectedSize = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
        if (assignment.length === 16 && (expectedSize !== FIXED_CANDIDATE_RANGE_SIZE || BigInt(assignment.interval.startId) % FIXED_CANDIDATE_RANGE_SIZE !== 0n))
          throw new Error("Server returned a partial or misaligned assignment.");
        snapshot.runInfo.activeAssignment = assignment; saveRun();
        publish({ state: "running" });
        updateProgress(assignment, 0, expectedSize, snapshot.runInfo.backend ?? "auto", "received");
        setMessage(`Your browser received candidate range ${assignment.prefix ?? ""}.`);
        const evaluated = await evaluateAssignment(assignment);
        if (evaluated?.expired) { delete snapshot.runInfo.activeAssignment; saveRun(); continue; }
        if (!evaluated) break;
        const result = evaluated.result ?? (evaluated.partialResults ? mergeUnitResults(assignment, evaluated.partialResults) : null);
        if (!result) throw new Error("The worker did not return a complete candidate-range result.");
        publish({ backendMessage: evaluated.fallbackReason
          ? `Automatic WebGPU failed (${evaluated.fallbackReason}); the full range was recomputed with the fastest measured CPU path.`
          : `Candidate range completed with ${evaluated.backendUsed === "webgpu" ? "WebGPU" : evaluated.backendUsed === "cpu-multicore" ? `multicore WASM CPU (${evaluated.cpuWorkers} workers)` : evaluated.backendUsed === "prefix-replay-multicore" ? `multicore prefix replay (${evaluated.cpuWorkers} workers)` : evaluated.backendUsed === "prefix-replay-single" ? "single-worker prefix replay" : "WASM CPU"}.` });
        completedLocal += expectedSize;
        snapshot.runInfo.completedLocal = completedLocal.toString();
        await uploadQueue.putPendingUpload({ submissionId: uuid(), assignment, result });
        delete snapshot.runInfo.activeAssignment; saveRun();
        publish({ message: "Work received. Your completed range is saved and being sent to the campaign." });
        const hasMore = snapshot.runInfo.pendingAssignments?.some(item => Date.parse(item.lease.expiresAt) > now());
        const savedConfig = readSavedRunConfiguration(storage);
        const canBatch = hasMore && snapshot.runInfo.activeBatchUploadEligible &&
          now() - snapshot.runInfo.activeBatchStartedAt < DEFAULT_BATCH_PROCESSING_WINDOW_MS && !savedConfig?.sendResultsImmediately && !pauseRequested && !stopRequested;
        if (canBatch) continue;
        if (!await deliverUploads()) { pauseForRetry("The completed result remains saved on this device until the server confirms its receipt."); break; }
        if (hasMore) snapshot.runInfo.activeBatchStartedAt = now();
        else { delete snapshot.runInfo.activeBatchStartedAt; delete snapshot.runInfo.activeBatchUploadEligible; }
        saveRun();
      }
    } catch (error) {
      failed = true;
      if (snapshot.runInfo) { snapshot.runInfo.state = "paused"; saveRun(); }
      publish({ state: "failed", message: `Run paused: ${error.message}` });
    } finally {
      running = false;
      if (snapshot.runInfo && (pauseRequested || stopRequested)) {
        snapshot.runInfo.state = pauseRequested ? "paused" : "stopped";
        saveRun();
      }
      await refreshStatus().catch(() => null);
      if (snapshot.runInfo && isAtLimit() && !pauseRequested && !stopRequested) {
        snapshot.runInfo.state = "completed"; saveRun();
      }
      publish({ running: false, state: failed ? "failed" : snapshot.runInfo?.state ?? "idle",
        ...(snapshot.scheduled ? { message: "Schedule is active. This page will start work during the selected window." } : {}) });
      pauseRequested = false; stopRequested = false;
    }
  }

  function cancelWorkers() { for (const worker of workers) worker.postMessage({ type: "cancel" }); }
  async function initialize() {
    if (disposed) return snapshot;
    try {
      const response = await fetchImpl("/api/v1/campaigns", { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/protobuf" } });
      if (!response.ok) throw new Error(`Server returned ${response.status}`);
      if (response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase() !== "application/protobuf") throw new Error("Server returned an invalid campaign response");
      const value = CampaignListResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
      const campaigns = value.itemsList.map(item => ({ campaignId: item.campaignId, length: item.length, evaluator: item.evaluator }));
      publish({ campaigns, campaignState: campaigns.length ? "ready" : "empty" });
    } catch (error) { publish({ campaigns: [], campaignState: "unavailable", message: `Campaign settings are unavailable: ${error.message}` }); }
    const saved = readRun(storage);
    if (saved?.runId) {
      const restored = { ...saved, state: ["completed", "stopped", "expired"].includes(saved.state) ? saved.state : "paused" };
      snapshot.runInfo = restored; completedLocal = BigInt(restored.completedLocal ?? "0");
      if (restored.expiresAt) deadlineMono = monotonicNow() + Math.max(0, Date.parse(restored.expiresAt) - now());
      if (restored.state !== saved.state) { saveRun(); }
      publish({ runInfo: restored, state: restored.state, message: "Saved run restored. Choose Resume to continue; work does not restart automatically." });
      await refreshStatus().catch(error => setMessage(`Saved run restored. Status is temporarily unavailable: ${error.message}`));
      const current = restored.activeAssignment ?? restored.pendingAssignments?.[0];
      if (current) updateProgress(current, "0", BigInt(current.interval.endId) - BigInt(current.interval.startId), restored.backend ?? "auto", "received", { restored: true });
    }
    void deliverUploads();
    documentImpl?.addEventListener("visibilitychange", onVisibilityChange);
    navigatorImpl?.serviceWorker?.addEventListener?.("message", onWakeMessage);
    globalThis.addEventListener?.("online", onOnline);
    globalThis.addEventListener?.("offline", onOffline);
    return snapshot;
  }
  function onWakeMessage() { void deliverUploads(); }
  function onOnline() { void deliverUploads(); }
  function onOffline() { void uploadQueue.getPendingUploads().then(records => { if (records?.length) publish({ uploadMessage: `${records.length} complete candidate-range result${records.length === 1 ? "" : "s"} safely queued; waiting for a connection.` }); }).catch(() => {}); }
  function onVisibilityChange() {
    if (documentImpl?.visibilityState === "hidden" && running && !pauseRequested) { pauseRequested = true; cancelWorkers(); }
    else if (documentImpl?.visibilityState === "visible" && snapshot.scheduled) void scheduleTick();
    else if (documentImpl?.visibilityState === "visible" && snapshot.state === "paused") setMessage("Page is visible. Choose Resume to continue; work does not restart automatically.");
  }
  async function scheduleTick() {
    if (!scheduledConfig || disposed) return;
    const inWindow = documentImpl?.visibilityState !== "hidden" && isWithinLocalSchedule(new Date(now()), scheduledConfig.schedule);
    if (!inWindow) {
      if (running && !pauseRequested) { pauseRequested = true; cancelWorkers(); }
      else if (!running) publish({ scheduled: true, state: "scheduled", message: "Waiting for the next selected schedule window. Keep this page open and visible." });
    } else if (!running) {
      if (snapshot.runInfo?.state === "paused") void loop();
      else void loop(scheduledConfig, scheduledPreflight);
    }
    if (scheduleTimer !== null) timers.clearTimeout(scheduleTimer);
    scheduleTimer = timers.setTimeout(() => { void scheduleTick(); }, 15_000);
  }
  let scheduledPreflight = null;
  function setAccountState(accountState) { publish({ accountState }); }
  async function start(config, preflight) {
    requireSignedIn();
    if (running) return;
    if (snapshot.runInfo && ["completed", "stopped", "expired"].includes(snapshot.runInfo.state)) {
      try { storage?.removeItem(RUN_STORAGE_KEY); } catch {}
      snapshot.runInfo = null;
    }
    if (snapshot.runInfo && config && snapshot.runInfo.campaignId !== config.campaignId) snapshot.runInfo = null;
    if (config?.mode === "schedule") {
      scheduledConfig = config;
      scheduledPreflight = preflight;
      publish({ scheduled: true, state: "scheduled" });
      await scheduleTick();
      return;
    }
    void loop(config, preflight);
  }
  async function resume() { requireSignedIn(); if (!running && snapshot.runInfo) void loop(); }
  async function pause() {
    if (!snapshot.runInfo || pauseRequested || stopRequested) return;
    pauseRequested = true; cancelWorkers();
    if (!running) { snapshot.runInfo.state = "paused"; saveRun(); publish({ state: "paused", message: "Paused. No additional candidate ranges will be requested until you resume." }); }
    else publish({ state: "stopping", message: "Pausing at the next evaluator slice. The incomplete candidate range stays assigned for retry…" });
  }
  async function stop() {
    if (!snapshot.runInfo && !scheduledConfig) return;
    stopRequested = true; pauseRequested = false; cancelWorkers();
    scheduledConfig = null; scheduledPreflight = null;
    if (scheduleTimer !== null) { timers.clearTimeout(scheduleTimer); scheduleTimer = null; }
    publish({ scheduled: false, ...(running ? { state: "stopping", message: "Stopping after the current evaluator slice…" } : {}) });
    if (!running && snapshot.runInfo) { snapshot.runInfo.state = "stopped"; saveRun(); publish({ state: "stopped", message: "Stopped. Any incomplete lease was returned; saved receipts remain queued." }); }
    else if (!running) publish({ state: "stopped", message: "Schedule stopped. No candidate range was requested." });
  }
  async function switchToCpu() {
    if (!snapshot.runInfo || running) return;
    snapshot.runInfo.backend = "cpu"; saveRun();
    publish({ runInfo: snapshot.runInfo, backendMessage: "This run is set to WASM CPU. Resume will retry the outstanding assignment on this run." });
  }
  function dispose() {
    if (disposed) return;
    disposed = true; pauseRequested = true; cancelWorkers();
    if (scheduleTimer !== null) timers.clearTimeout(scheduleTimer);
    scheduledConfig = null; scheduledPreflight = null;
    documentImpl?.removeEventListener("visibilitychange", onVisibilityChange);
    globalThis.removeEventListener?.("online", onOnline); globalThis.removeEventListener?.("offline", onOffline);
    listeners.clear();
  }
  return { subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getSnapshot: () => snapshot, initialize, setAccountState, start, resume, pause, stop, switchToCpu,
    refreshStatus, dispose };
}
