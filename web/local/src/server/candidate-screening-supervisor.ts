import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import type { LocalDomainService } from "./local-service.ts";

interface ScreeningResult {
  termination: "halted" | "cycle" | "error";
  steps: string;
  outputCharacters: string;
  accessMask: number;
  outputOperandMask: number;
}

export interface CandidateScreeningSupervisorOptions {
  modulePath: string;
  binaryPath: string;
  attemptTimeoutMs?: number;
  pollIntervalMs?: number;
  onError?: (error: unknown) => void;
}

/** One bounded worker evaluates representatives; failed attempts go back as full ready ranges. */
export class CandidateScreeningSupervisor {
  readonly #service: LocalDomainService;
  readonly #options: Required<CandidateScreeningSupervisorOptions>;
  #worker: Worker | undefined;
  #workerJob: { requestId: string; resolve(value: ScreeningResult): void; reject(error: Error): void } | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #activeClaimId: string | undefined;
  #started = false;
  #stopping = false;
  #tickPromise: Promise<boolean> | undefined;

  constructor(service: LocalDomainService, options: CandidateScreeningSupervisorOptions) {
    this.#service = service;
    this.#options = { ...options, attemptTimeoutMs: options.attemptTimeoutMs ?? 15_000,
      pollIntervalMs: options.pollIntervalMs ?? 250, onError: options.onError ?? (error => console.error("Candidate screening failed", error)) };
    for (const [name, value] of [["attemptTimeoutMs", this.#options.attemptTimeoutMs], ["pollIntervalMs", this.#options.pollIntervalMs]] as const) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive integer`);
    }
    if (this.#options.attemptTimeoutMs > 120_000) throw new RangeError("attemptTimeoutMs cannot exceed 120000");
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#stopping = false;
    this.#service.recoverCandidateScreeningClaims();
    this.#schedule(0);
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#activeClaimId) this.#service.failCandidateScreening(this.#activeClaimId, "screening interrupted by service shutdown");
    this.#activeClaimId = undefined;
    await this.#terminateWorker(new Error("candidate screening supervisor stopped"));
    await this.#tickPromise?.catch(() => undefined);
    this.#started = false;
  }

  #schedule(delay: number): void {
    if (this.#stopping) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (!this.#tickPromise) {
        this.#tickPromise = this.#tick().catch(error => {
          this.#options.onError(error);
          return false;
        });
      }
      void this.#tickPromise.then(worked => {
        this.#tickPromise = undefined;
        this.#schedule(worked ? 0 : Math.max(this.#options.pollIntervalMs, 1_000));
      });
    }, delay);
    this.#timer.unref();
  }

  async #tick(): Promise<boolean> {
    let worked = false;
    for (const campaign of this.#service.listCampaigns()) {
      if (this.#stopping || campaign.length !== 16) continue;
      while (!this.#stopping) {
        const claim = this.#service.claimCandidateScreening(campaign.campaignId, this.#options.attemptTimeoutMs);
        if (!claim) break;
        this.#activeClaimId = claim.claimId;
        worked = true;
        const started = performance.now();
        try {
          const result = await this.#evaluate(claim.representativeId, campaign.length);
          if (result.termination === "error") throw new Error("canonical evaluator reported an error for the screening representative");
          this.#service.completeCandidateScreening({ claimId: claim.claimId, ...result,
            latencyMs: Math.max(0, Math.round(performance.now() - started)) });
        } catch (error) {
          if (this.#stopping) break;
          const timedOut = error instanceof Error && error.message.includes("timed out");
          this.#service.failCandidateScreening(claim.claimId, error instanceof Error ? error.message : String(error), timedOut);
          this.#options.onError(error);
        } finally { this.#activeClaimId = undefined; }
      }
    }
    return worked;
  }

  #evaluate(id: string, length: number): Promise<ScreeningResult> {
    const worker = this.#getWorker();
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#workerJob?.requestId !== requestId) return;
        this.#workerJob = undefined;
        void this.#terminateWorker(new Error(`candidate screening timed out after ${this.#options.attemptTimeoutMs} ms`));
        reject(new Error(`candidate screening timed out after ${this.#options.attemptTimeoutMs} ms`));
      }, this.#options.attemptTimeoutMs);
      this.#workerJob = { requestId, resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); } };
      worker.postMessage({ requestId, id, length });
    });
  }

  #getWorker(): Worker {
    if (this.#worker) return this.#worker;
    const worker = new Worker(new URL("./candidate-screening-worker.ts", import.meta.url), {
      workerData: { modulePath: this.#options.modulePath, binaryPath: this.#options.binaryPath },
      // Node test runners and launchers can put process-level flags in execArgv
      // that Worker rejects. The worker only needs Node's built-in TS stripping.
      execArgv: process.execArgv.filter(argument => argument === "--experimental-strip-types"),
    });
    worker.on("message", (message: ScreeningResult & { requestId?: string; error?: string }) => {
      const pending = this.#workerJob;
      if (!pending || message.requestId !== pending.requestId) return;
      this.#workerJob = undefined;
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message);
    });
    worker.on("error", error => {
      if (this.#worker !== worker) return;
      this.#worker = undefined;
      this.#workerJob?.reject(error);
      this.#workerJob = undefined;
    });
    worker.on("exit", code => {
      if (this.#worker !== worker) return;
      this.#worker = undefined;
      if (code !== 0) {
        this.#workerJob?.reject(new Error(`candidate screening worker exited with code ${code}`));
        this.#workerJob = undefined;
      }
    });
    this.#worker = worker;
    return worker;
  }

  async #terminateWorker(reason: Error): Promise<void> {
    const worker = this.#worker;
    this.#worker = undefined;
    this.#workerJob?.reject(reason);
    this.#workerJob = undefined;
    if (worker) await worker.terminate().catch(() => undefined);
  }
}
