import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { LocalDomainService, type ReplayWorkItem, type ReplayResultSlice } from "./local-service.ts";

const HEADER_BYTES = 32;
const MAX_FRAME_BYTES = 256 * 1024 * 1024;
const MAX_STDERR_BYTES = 1024 * 1024;

function u32(frame: Buffer, offset: number): number {
  return frame.readUInt32LE(offset);
}

function parseFrame(frame: Buffer): ReplayResultSlice {
  if (frame.length < HEADER_BYTES || frame.toString("ascii", 0, 4) !== "P18R" || u32(frame, 4) !== 1) {
    throw new Error("native replay worker returned an invalid frame header");
  }
  const status = u32(frame, 8);
  const steps = ((BigInt(u32(frame, 16)) << 32n) | BigInt(u32(frame, 12))).toString();
  const actualScore = ((BigInt(u32(frame, 24)) << 32n) | BigInt(u32(frame, 20))).toString();
  const checkpointSize = u32(frame, 28);
  if (frame.length !== HEADER_BYTES + checkpointSize || checkpointSize > MAX_FRAME_BYTES) {
    throw new Error("native replay worker returned an invalid checkpoint size");
  }
  const names: Record<number, ReplayResultSlice["status"]> = { 0: "halted", 1: "cycle", 2: "pending", 3: "error" };
  const namedStatus = names[status];
  if (!namedStatus) throw new Error("native replay worker returned an unknown status");
  if ((namedStatus === "pending") !== (checkpointSize > 0)) {
    throw new Error("native replay worker checkpoint/status mismatch");
  }
  return { status: namedStatus, actualScore, steps,
    ...(checkpointSize ? { checkpoint: Buffer.from(frame.subarray(HEADER_BYTES)) } : {}) };
}

function invoke(executablePath: string, work: ReplayWorkItem,
  onChild: (child: ChildProcessWithoutNullStreams | undefined) => void): Promise<ReplayResultSlice> {
  return new Promise((resolve, reject) => {
    const child: ChildProcessWithoutNullStreams = spawn(executablePath,
      [String(work.length), work.candidateId], { stdio: ["pipe", "pipe", "pipe"] });
    onChild(child);
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    let outputBytes = 0;
    let errorBytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_FRAME_BYTES + HEADER_BYTES) {
        child.kill("SIGKILL");
        reject(new Error("native replay checkpoint exceeded the 256 MiB safety cap"));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errorBytes >= MAX_STDERR_BYTES) return;
      const retained = chunk.subarray(0, MAX_STDERR_BYTES - errorBytes);
      errorBytes += retained.length;
      errors.push(Buffer.from(retained));
    });
    child.once("error", reject);
    child.once("close", code => {
      onChild(undefined);
      if (code !== 0) {
        reject(new Error(`native replay worker exited ${code}: ${Buffer.concat(errors).toString("utf8")}`));
        return;
      }
      try { resolve(parseFrame(Buffer.concat(chunks))); } catch (error) { reject(error); }
    });
    if (work.checkpoint) child.stdin.end(work.checkpoint);
    else child.stdin.end();
  });
}

export interface ReplaySupervisorOptions {
  executablePath: string;
  pollIntervalMs?: number;
  onError?: (error: unknown) => void;
}

/** Durable, single-concurrency ingestion and bounded native replay scheduler. */
export class ReplaySupervisor {
  readonly #service: LocalDomainService;
  readonly #options: Required<ReplaySupervisorOptions>;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #activeChild: ChildProcessWithoutNullStreams | undefined;
  #tickPromise: Promise<void> | undefined;
  #started = false;
  #busy = false;

  constructor(service: LocalDomainService, options: ReplaySupervisorOptions) {
    this.#service = service;
    this.#options = {
      executablePath: options.executablePath,
      pollIntervalMs: options.pollIntervalMs ?? 250,
      onError: options.onError ?? (error => process.stderr.write(`Proposal 18 replay worker: ${String(error)}\n`)),
    };
    if (!Number.isSafeInteger(this.#options.pollIntervalMs) || this.#options.pollIntervalMs <= 0) {
      throw new RangeError("pollIntervalMs must be a positive safe integer");
    }
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#service.recoverInterruptedReplays();
    this.#schedule(0);
  }

  async runOne(): Promise<"idle" | "ingested" | "pending" | "replayed" | "rejected"> {
    this.#service.sweepExpiredRuns();
    const ingestion = this.#service.pendingOutbox().find(item => item.kind === "ingest-submission");
    if (ingestion) {
      const payload = ingestion.payload as { submissionId?: unknown };
      if (typeof payload.submissionId !== "string") throw new Error("ingestion outbox payload lacks submissionId");
      this.#service.ingestOne(payload.submissionId);
      return "ingested";
    }
    const work = this.#service.claimReplayOne();
    if (!work) return "idle";
    try {
      const slice = await invoke(this.#options.executablePath, work, child => { this.#activeChild = child; });
      return this.#service.recordReplaySlice(work, slice);
    } catch (error) {
      this.#service.retryReplay(work);
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.#started = false;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    const child = this.#activeChild;
    if (child && child.exitCode === null) {
      const exited = new Promise<void>(resolve => child.once("close", () => resolve()));
      child.kill("SIGTERM");
      await exited;
    }
    await this.#tickPromise;
    this.#activeChild = undefined;
  }

  #schedule(delay: number): void {
    if (!this.#started) return;
    this.#timer = setTimeout(() => {
      const tick = this.#tick();
      this.#tickPromise = tick;
      void tick.finally(() => {
        if (this.#tickPromise === tick) this.#tickPromise = undefined;
      });
    }, delay);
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
    } finally {
      this.#busy = false;
    }
  }
}
