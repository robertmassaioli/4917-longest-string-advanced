import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ReplayPort } from "./replay-port.ts";
import type { ReplayWorkItem, ReplayResultSlice } from "../server/local-service.ts";
import { MAX_REPLAY_CHECKPOINT_BYTES } from "./replay-limits.ts";
import type { WinnerReplayExecutor } from "../../../../coordinator/core/winner-replay.ts";

const HEADER_BYTES = 32;
const MAX_STDERR_BYTES = 64 * 1024;

function u32(frame: Buffer, offset: number): number { return frame.readUInt32LE(offset); }

function parseHeader(frame: Buffer): { status: ReplayResultSlice["status"]; steps: string; actualScore: string; checkpointSize: number } {
  if (frame.length < HEADER_BYTES || frame.toString("ascii", 0, 4) !== "P18R" || u32(frame, 4) !== 1) {
    throw new Error("native replay worker returned an invalid frame header");
  }
  const statuses: Record<number, ReplayResultSlice["status"]> = { 0: "halted", 1: "cycle", 2: "pending", 3: "error" };
  const status = statuses[u32(frame, 8)];
  if (!status) throw new Error("native replay worker returned an unknown status");
  const steps = ((BigInt(u32(frame, 16)) << 32n) | BigInt(u32(frame, 12))).toString();
  const actualScore = ((BigInt(u32(frame, 24)) << 32n) | BigInt(u32(frame, 20))).toString();
  const checkpointSize = u32(frame, 28);
  if (checkpointSize > MAX_REPLAY_CHECKPOINT_BYTES || ((status === "pending") !== (checkpointSize > 0))) {
    throw new Error("native replay worker returned an invalid checkpoint size/status");
  }
  return { status, steps, actualScore, checkpointSize };
}

function signalWithEscalation(child: ChildProcessWithoutNullStreams, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.killed && child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(escalation); child.off("close", finish); resolve(); };
    const escalation = setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, graceMs);
    child.once("close", finish);
    child.kill("SIGTERM");
  });
}

function invoke(executablePath: string, work: { length: number; candidateId: string; checkpoint?: Uint8Array | null }, options: {
  timeoutMs: number; killGraceMs: number; instructionBudget: number;
  onChild: (child: ChildProcessWithoutNullStreams | undefined) => void;
}): Promise<ReplayResultSlice> {
  return new Promise((resolve, reject) => {
    const child = spawn(executablePath, [String(work.length), work.candidateId, String(options.instructionBudget)],
      { stdio: ["pipe", "pipe", "pipe"] });
    options.onChild(child);
    let frame = Buffer.alloc(0);
    let used = 0;
    let expectedBytes: number | undefined;
    let stderr = "";
    let failure: Error | undefined;
    let settled = false;
    const timer = setTimeout(() => fail(new Error(`native replay worker exceeded ${options.timeoutMs} ms`)), options.timeoutMs);
    const fail = (error: Error) => {
      if (failure) return;
      failure = error;
      void signalWithEscalation(child, options.killGraceMs);
    };
    const append = (chunk: Buffer) => {
      const limit = HEADER_BYTES + MAX_REPLAY_CHECKPOINT_BYTES;
      if (used + chunk.length > limit || (expectedBytes !== undefined && used + chunk.length > expectedBytes)) {
        fail(new Error("native replay worker exceeded its checkpoint frame limit"));
        return;
      }
      const needed = used + chunk.length;
      if (needed > frame.length) {
        let capacity = Math.max(HEADER_BYTES, frame.length || HEADER_BYTES);
        while (capacity < needed) capacity = Math.min(limit, Math.max(capacity * 2, needed));
        const next = Buffer.allocUnsafe(capacity);
        if (used) frame.copy(next, 0, 0, used);
        frame = next;
      }
      chunk.copy(frame, used);
      used = needed;
      if (expectedBytes === undefined && used >= HEADER_BYTES) {
        try {
          expectedBytes = HEADER_BYTES + parseHeader(frame).checkpointSize;
          if (used > expectedBytes) fail(new Error("native replay worker wrote bytes beyond its declared frame"));
        }
        catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
      }
    };
    child.stdout.on("data", append);
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString("utf8", 0, MAX_STDERR_BYTES - stderr.length);
    });
    child.once("error", error => { failure = error; });
    child.once("close", code => {
      clearTimeout(timer);
      options.onChild(undefined);
      if (settled) return;
      settled = true;
      if (failure) { reject(failure); return; }
      if (code !== 0) { reject(new Error(`native replay worker exited ${code}: ${stderr}`)); return; }
      try {
        if (expectedBytes === undefined || used !== expectedBytes) throw new Error("native replay worker returned a truncated frame");
        const header = parseHeader(frame);
        resolve({ status: header.status, steps: header.steps, actualScore: header.actualScore,
          ...(header.checkpointSize ? { checkpoint: frame.subarray(HEADER_BYTES, expectedBytes) } : {}) });
      } catch (error) { reject(error); }
    });
    if (work.checkpoint) child.stdin.end(work.checkpoint);
    else child.stdin.end();
  });
}

/** Reuses the exact bounded P18R native framing used by the local scheduler. */
export class NativeReplayExecutor implements WinnerReplayExecutor {
  readonly buildId: string;
  readonly semanticsRevision: string;
  readonly #executablePath: string;
  readonly #timeoutMs: number;
  readonly #killGraceMs: number;
  readonly #instructionBudget: number;
  constructor(options: { executablePath: string; buildId: string; semanticsRevision: string; timeoutMs?: number; killGraceMs?: number; instructionBudget?: number }) {
    if (!options.executablePath || !options.buildId || !options.semanticsRevision) throw new TypeError("native replay executor path and trusted evaluator identity are required");
    this.#executablePath = options.executablePath; this.buildId = options.buildId; this.semanticsRevision = options.semanticsRevision;
    this.#timeoutMs = options.timeoutMs ?? 20_000; this.#killGraceMs = options.killGraceMs ?? 500; this.#instructionBudget = options.instructionBudget ?? 100_000;
    for (const [name, value] of [["timeoutMs", this.#timeoutMs], ["killGraceMs", this.#killGraceMs], ["instructionBudget", this.#instructionBudget]] as const)
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
    if (this.#instructionBudget > 0xffff_ffff) throw new RangeError("instructionBudget must fit uint32");
  }
  runSlice(input: { length: number; candidateId: string; checkpoint: Uint8Array | null }) {
    return invoke(this.#executablePath, input, { timeoutMs: this.#timeoutMs, killGraceMs: this.#killGraceMs,
      instructionBudget: this.#instructionBudget, onChild: () => undefined });
  }
}

export interface ReplaySupervisorOptions {
  executablePath: string;
  executor?: WinnerReplayExecutor;
  pollIntervalMs?: number;
  maintenanceIntervalMs?: number;
  maintenancePageSize?: number;
  ingestionBurst?: number;
  executionLeaseMs?: number;
  timeoutMs?: number;
  killGraceMs?: number;
  instructionBudget?: number;
  recoveryPageSize?: number;
  onError?: (error: unknown) => void;
}

/** Durable replay scheduler. Multiple instances coordinate through expiring SQLite claims. */
export class ReplaySupervisor {
  readonly #service: ReplayPort;
  readonly #options: Required<Omit<ReplaySupervisorOptions, "executor">>;
  readonly #executor: WinnerReplayExecutor | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #maintenanceTimer: ReturnType<typeof setTimeout> | undefined;
  #activeChild: ChildProcessWithoutNullStreams | undefined;
  #tickPromise: Promise<void> | undefined;
  #maintenancePromise: Promise<void> | undefined;
  #started = false;
  #busy = false;
  #ingestionsSinceReplay = 0;

  constructor(service: ReplayPort, options: ReplaySupervisorOptions) {
    this.#service = service;
    this.#executor = options.executor;
    this.#options = {
      executablePath: options.executablePath,
      pollIntervalMs: options.pollIntervalMs ?? 250,
      maintenanceIntervalMs: options.maintenanceIntervalMs ?? 1_000,
      maintenancePageSize: options.maintenancePageSize ?? 32,
      ingestionBurst: options.ingestionBurst ?? 4,
      executionLeaseMs: options.executionLeaseMs ?? 30_000,
      timeoutMs: options.timeoutMs ?? 20_000,
      killGraceMs: options.killGraceMs ?? 500,
      instructionBudget: options.instructionBudget ?? 100_000,
      recoveryPageSize: options.recoveryPageSize ?? 32,
      onError: options.onError ?? (error => process.stderr.write(`Proposal 18 replay worker: ${String(error)}\n`)),
    };
    for (const name of ["pollIntervalMs", "maintenanceIntervalMs", "maintenancePageSize", "ingestionBurst", "executionLeaseMs", "timeoutMs", "killGraceMs", "instructionBudget", "recoveryPageSize"] as const) {
      if (!Number.isSafeInteger(this.#options[name]) || this.#options[name] <= 0) throw new RangeError(`${name} must be a positive safe integer`);
    }
    if (this.#options.executionLeaseMs < this.#options.timeoutMs + this.#options.killGraceMs) {
      throw new RangeError("executionLeaseMs must exceed timeoutMs plus killGraceMs");
    }
    if (this.#options.instructionBudget > 0xffff_ffff) throw new RangeError("instructionBudget must fit uint32");
    if (this.#options.recoveryPageSize > 1024) throw new RangeError("recoveryPageSize must not exceed 1024");
    if (this.#options.maintenancePageSize > 1024) throw new RangeError("maintenancePageSize must not exceed 1024");
    if (this.#options.ingestionBurst > 1024) throw new RangeError("ingestionBurst must not exceed 1024");
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#schedule(0);
    this.#scheduleMaintenance(0);
  }

  async runOne(): Promise<"idle" | "ingested" | "pending" | "replayed" | "rejected"> {
    await this.#runMaintenancePage();
    const ingestion = this.#service.nextPendingIngestion();
    if (ingestion && this.#ingestionsSinceReplay < this.#options.ingestionBurst) {
      this.#ingestionsSinceReplay++;
      this.#ingest(ingestion);
      return "ingested";
    }
    const work = this.#service.claimReplayOne(this.#options.executionLeaseMs);
    if (!work) {
      if (ingestion) {
        this.#ingestionsSinceReplay++;
        this.#ingest(ingestion);
        return "ingested";
      }
      return "idle";
    }
    this.#ingestionsSinceReplay = 0;
    try {
      const executableWork = { ...work, checkpoint: await this.#service.readReplayCheckpoint(work) };
      let slice;
      if (this.#executor) {
        const executed = await this.#executor.runSlice({ replayId: work.replayId, semanticsRevision: work.semanticsRevision,
          sourceEvaluatorBuildId: "local-source", length: work.length, candidateId: work.candidateId,
          claimedScore: work.claimedScore, generation: String(work.generation), checkpoint: executableWork.checkpoint });
        slice = { status: executed.status, steps: executed.steps, actualScore: executed.actualScore,
          ...(executed.checkpoint ? { checkpoint: Buffer.from(executed.checkpoint) } : {}) };
      } else {
        slice = await invoke(this.#options.executablePath, executableWork, {
          timeoutMs: this.#options.timeoutMs, killGraceMs: this.#options.killGraceMs,
          instructionBudget: this.#options.instructionBudget,
          onChild: child => { this.#activeChild = child; },
        });
      }
      return await this.#service.recordReplaySliceDurable(work, slice);
    } catch (error) {
      this.#service.retryReplay(work);
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.#started = false;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#maintenanceTimer !== undefined) clearTimeout(this.#maintenanceTimer);
    this.#maintenanceTimer = undefined;
    const child = this.#activeChild;
    if (child) await signalWithEscalation(child, this.#options.killGraceMs);
    await Promise.all([this.#tickPromise, this.#maintenancePromise].filter((promise): promise is Promise<void> => promise !== undefined));
    this.#activeChild = undefined;
  }

  #schedule(delay: number): void {
    if (!this.#started) return;
    this.#timer = setTimeout(() => {
      const tick = this.#tick();
      this.#tickPromise = tick;
      void tick.finally(() => { if (this.#tickPromise === tick) this.#tickPromise = undefined; });
    }, delay);
  }

  #scheduleMaintenance(delay: number): void {
    if (!this.#started) return;
    this.#maintenanceTimer = setTimeout(() => {
      const maintenance = this.#runMaintenancePage();
      this.#maintenancePromise = maintenance;
      void maintenance.catch(error => this.#options.onError(error)).finally(() => {
        if (this.#maintenancePromise === maintenance) this.#maintenancePromise = undefined;
        this.#scheduleMaintenance(this.#options.maintenanceIntervalMs);
      });
    }, delay);
  }

  async #runMaintenancePage(): Promise<void> {
    this.#service.sweepExpiredLeases(this.#options.maintenancePageSize);
    this.#service.recoverInterruptedReplays(this.#options.recoveryPageSize);
  }

  #ingest(ingestion: { outboxId: string; submissionId: string }): void {
    try { this.#service.ingestOne(ingestion.submissionId); }
    catch (error) {
      this.#service.retryIngestion(ingestion.outboxId, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async #tick(): Promise<void> {
    if (!this.#started || this.#busy) return;
    this.#busy = true;
    try {
      const result = await this.runOne();
      this.#schedule(result === "pending" || result === "ingested" || result === "replayed" || result === "rejected"
        ? 0 : this.#options.pollIntervalMs);
    } catch (error) {
      this.#options.onError(error);
      this.#schedule(this.#options.pollIntervalMs);
    } finally { this.#busy = false; }
  }
}
