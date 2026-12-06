import { parseAssignedInterval } from "../shared/domain.ts";
import type {
  ApplicationPort, CreateRunInput, EvidenceWinnerPage, GuestSession, LeaseOutcome, LeaseRenewalOutcome, LeaseRenewalRequest,
  LeaseRequest, ReportEvidenceStatus, Run, RunEvidencePage, RunListOptions, RunReceiptPage, RunStatus,
  RunStatusOptions, SubmissionReceipt, SubmitUnitResultInput,
} from "../coordinator/core/contracts.ts";
import type { GuestRunPort } from "../coordinator/core/guest-run-port.ts";
import type { GuestLeasePort } from "../coordinator/core/guest-lease-port.ts";
import type { GuestRunLifecyclePort } from "../coordinator/core/guest-run-lifecycle-port.ts";
import type { ReceiptStore } from "../coordinator/core/receipt-store.ts";
import type { IngestionStore } from "../coordinator/core/ingestion-store.ts";
import { canonicalReceiptCommand } from "./dynamo-receipt-store.ts";
import type { DynamoRunReadModel } from "./dynamo-run-read-model.ts";
import type { DynamoRangeLeaseStore } from "./dynamo-range-lease-store.ts";
import type { DynamoRunLifecycleStore } from "./dynamo-run-lifecycle-store.ts";

export interface DynamoApplicationPortOptions {
  guestRuns: GuestRunPort;
  leases: GuestLeasePort & Pick<DynamoRangeLeaseStore, "setDueLeaseRecovery">;
  lifecycle: GuestRunLifecyclePort & Pick<DynamoRunLifecycleStore, "recoverDueLeases">;
  receipts: ReceiptStore;
  ingestion: IngestionStore;
  reads: Pick<DynamoRunReadModel, "listRunReceipts" | "listRunEvidence" | "listEvidenceWinners" | "pendingIngestionCount">;
}

/** In-process composition of the durable Dynamo adapters behind the portable ApplicationPort. */
export class DynamoApplicationPort implements ApplicationPort {
  readonly #guestRuns: GuestRunPort;
  readonly #leases: GuestLeasePort;
  readonly #lifecycle: GuestRunLifecyclePort;
  readonly #receipts: ReceiptStore;
  readonly #ingestion: IngestionStore;
  readonly #reads: DynamoApplicationPortOptions["reads"];
  constructor(options: DynamoApplicationPortOptions) {
    this.#guestRuns = options.guestRuns; this.#leases = options.leases; this.#lifecycle = options.lifecycle;
    this.#receipts = options.receipts; this.#ingestion = options.ingestion; this.#reads = options.reads;
    options.leases.setDueLeaseRecovery((runId, ownerId) => options.lifecycle.recoverDueLeases(32, runId, ownerId));
  }

  createGuestSession(tokenHash: string, guestId: string): Promise<GuestSession> { return Promise.resolve(this.#guestRuns.createGuestSession(tokenHash, guestId)); }
  guestForTokenHash(tokenHash: string): Promise<string | undefined> { return Promise.resolve(this.#guestRuns.guestForTokenHash(tokenHash)); }
  createRun(input: CreateRunInput): Promise<Run> { return Promise.resolve(this.#guestRuns.createRun(input)); }
  getRun(runId: string): Promise<Run | undefined> { return Promise.resolve(this.#guestRuns.getRun(runId)); }

  async runStatus(runId: string, options?: RunStatusOptions): Promise<RunStatus> {
    const run = await this.#ownedRun(runId);
    return this.#lifecycle.runStatus(runId, run.guestId, options);
  }
  async pauseRun(runId: string): Promise<Run> {
    const run = await this.#ownedRun(runId); await this.#lifecycle.pauseRun(runId, run.guestId);
    return (await this.#ownedRun(runId));
  }
  async resumeRun(runId: string): Promise<Run> {
    const run = await this.#ownedRun(runId); await this.#lifecycle.resumeRun(runId, run.guestId);
    return (await this.#ownedRun(runId));
  }
  async stopRun(runId: string): Promise<Run> {
    const run = await this.#ownedRun(runId); await this.#lifecycle.stopRun(runId, run.guestId);
    return (await this.#ownedRun(runId));
  }
  async leaseOutcome(input: LeaseRequest): Promise<LeaseOutcome> {
    const run = await this.#ownedRun(input.runId);
    return this.#leases.leaseOutcome(input, run.guestId);
  }
  async renewLease(input: LeaseRenewalRequest): Promise<LeaseRenewalOutcome> {
    const run = await this.#ownedRun(input.runId);
    return this.#lifecycle.renewLease(input, run.guestId);
  }
  async submit(input: SubmitUnitResultInput): Promise<SubmissionReceipt> {
    const assignment = parseAssignedInterval(input.assignment), run = await this.#ownedRun(assignment.runId);
    return this.#receipts.receive(canonicalReceiptCommand(input, run.guestId));
  }
  listRunReceipts(runId: string, options?: RunListOptions): Promise<RunReceiptPage> { return this.#reads.listRunReceipts(runId, options); }
  listRunEvidence(runId: string, options?: RunListOptions): Promise<RunEvidencePage> { return this.#reads.listRunEvidence(runId, options); }
  listEvidenceWinners(runId: string, submissionId: string, options?: RunListOptions): Promise<EvidenceWinnerPage> {
    return this.#reads.listEvidenceWinners(runId, submissionId, options);
  }
  pendingIngestionCount(runId: string): Promise<number> { return this.#reads.pendingIngestionCount(runId); }

  /** Exposes durable ingestion to an in-process worker composition without widening ApplicationPort. */
  ingestionStore(): IngestionStore { return this.#ingestion; }

  async #ownedRun(runId: string): Promise<Run> {
    const run = await this.#guestRuns.getRun(runId);
    if (!run) throw new RangeError("run does not exist");
    return run;
  }
}
