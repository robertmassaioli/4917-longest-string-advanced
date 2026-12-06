import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAssignedInterval } from "../shared/domain.ts";
import type { ApplicationPortContractFixture } from "../coordinator/testing/application-port.contract.ts";
import { registerApplicationPortContract } from "../coordinator/testing/application-port.contract.ts";
import type { Campaign, CreateRunInput, LeaseRenewalRequest, LeaseRequest, Run, RunStatusOptions, SubmitUnitResultInput } from "../coordinator/core/contracts.ts";
import { DynamoApplicationPort } from "./dynamo-application-port.ts";

/** Deterministic in-memory stand-ins for Dynamo adapters; the separately tested store fakes cover Dynamo commands/transactions. */
class ComposedStoreFixture {
  now = 1_800_000_000_000;
  readonly campaigns = new Map<string, Campaign>();
  readonly guests = new Map<string, string>();
  readonly runs = new Map<string, Run>();
  readonly next = new Map<string, bigint>();
  readonly requests = new Map<string, any>();
  readonly renewals = new Map<string, any>();
  readonly jobs = new Map<string, any>();
  readonly receipts = new Map<string, any>();
  readonly byJob = new Map<string, string>();
  generation = 0n;
  jobNumber = 0;
  recovered = 0;
  #date() { return new Date(this.now).toISOString(); }
  #run(runId: string) {
    const run = this.runs.get(runId); if (!run) throw new RangeError("run does not exist");
    if (run.expiresAt && Date.parse(run.expiresAt) <= this.now && run.state !== "stopped") run.state = "expired";
    return run;
  }
  #activeJobs(runId: string) { return [...this.jobs.values()].filter(job => job.runId === runId && job.state === "leased"); }
  #releaseExpired(runId: string) {
    for (const job of this.#activeJobs(runId)) if (job.expiresAtMs <= this.now) { job.state = "ready"; }
  }
  #assign(run: Run, job: any, expiryMs: number) {
    return { protocolVersion: 1, kind: "assigned-interval", jobId: job.jobId, campaignId: run.campaignId, runId: run.runId,
      length: this.campaigns.get(run.campaignId)!.length,
      interval: { startId: job.start.toString(), endId: job.end.toString() },
      lease: { generation: job.generation.toString(), token: job.token, expiresAt: new Date(expiryMs).toISOString() },
      evaluator: this.campaigns.get(run.campaignId)!.evaluator };
  }
  readonly guestRuns = {
    createGuestSession: async (tokenHash: string, guestId: string) => { this.guests.set(tokenHash, guestId); return { guestId, createdAt: this.#date() }; },
    guestForTokenHash: async (tokenHash: string) => this.guests.get(tokenHash),
    createRun: async (input: CreateRunInput) => {
      const campaign = this.campaigns.get(input.campaignId); if (!campaign) throw new RangeError("campaign does not exist");
      const stop = input.stopCondition ?? { kind: "count" as const };
      const expiry = stop.kind === "duration" ? this.now + stop.durationMs : stop.kind === "deadline" ? Date.parse(stop.deadlineAt) : null;
      const run: Run = { runId: input.runId, guestId: input.guestId, campaignId: input.campaignId,
        candidateAllowance: input.candidateAllowance ?? (1n << BigInt(campaign.length)).toString(), allocatedCandidates: "0",
        state: "created", createdAt: this.#date(), stopCondition: stop, expiresAt: expiry === null ? null : new Date(expiry).toISOString() };
      this.runs.set(run.runId, run); this.next.set(run.runId, 0n); return run;
    },
    getRun: async (runId: string) => this.runs.has(runId) ? this.#run(runId) : undefined,
  };
  readonly leases = {
    setDueLeaseRecovery: (callback: (runId: string, ownerId: string) => Promise<number>) => { this.recover = callback; },
    leaseOutcome: async (input: LeaseRequest, ownerId: string) => {
      const run = this.#run(input.runId); if (run.guestId !== ownerId) throw new RangeError("run does not exist");
      this.#releaseExpired(run.runId);
      if (run.state === "paused") return { status: "paused" as const };
      if (run.state === "stopped") return { status: "stopped" as const };
      if (run.state === "expired") return { status: "expired" as const };
      const prior = this.requests.get(`${run.runId}\0${input.requestId}`);
      if (prior) {
        if (prior.signature !== JSON.stringify(input)) throw new RangeError("request ID conflicts with another request");
        if (prior.outcome.status === "leased" && (prior.expiresAtMs <= this.now || this.jobs.get(prior.outcome.assignment.jobId)?.state !== "leased"))
          return { status: "waiting" as const };
        return prior.outcome;
      }
      const active = this.#activeJobs(run.runId), capUnits = input.maxOutstandingUnits ?? Number.MAX_SAFE_INTEGER;
      const capCandidates = BigInt(input.maxOutstandingCandidates ?? run.candidateAllowance);
      const outstanding = active.reduce((sum, job) => sum + job.end - job.start, 0n);
      if (active.length >= capUnits || outstanding >= capCandidates) return { status: "waiting" as const, reason: "reservation-limit" as const };
      let start = this.next.get(run.runId)!;
      const ready = [...this.jobs.values()].find(job => job.runId === run.runId && job.state === "ready");
      let end: bigint;
      if (ready) { start = ready.start; end = ready.end; ready.state = "leased"; }
      else {
        const campaign = this.campaigns.get(run.campaignId)!, max = 1n << BigInt(campaign.length * 4);
        const allocated = BigInt(run.allocatedCandidates), allowance = BigInt(run.candidateAllowance);
        if (allocated >= allowance || start >= max) return { status: "exhausted" as const };
        const amount = [BigInt(input.requestedCandidates), allowance - allocated, max - start, capCandidates - outstanding]
          .reduce((a, b) => a < b ? a : b);
        if (amount <= 0n) return { status: "waiting" as const, reason: "reservation-limit" as const };
        end = start + amount; this.next.set(run.runId, end);
      }
      this.generation++;
      const job = ready ?? { jobId: `job-${++this.jobNumber}`, runId: run.runId, start, end, state: "leased" };
      job.state = "leased"; job.generation = this.generation; job.token = `token-${this.generation}`;
      const runExpiry = run.expiresAt ? Date.parse(run.expiresAt) : Infinity;
      job.expiresAtMs = Math.min(this.now + input.leaseDurationMs, runExpiry);
      this.jobs.set(job.jobId, job); run.allocatedCandidates = (BigInt(run.allocatedCandidates) + end - start).toString(); run.state = "active";
      const assignment = this.#assign(run, job, job.expiresAtMs), outcome = { status: "leased" as const, assignment };
      this.requests.set(`${run.runId}\0${input.requestId}`, { signature: JSON.stringify(input), outcome, expiresAtMs: job.expiresAtMs }); return outcome;
    },
  };
  private recover?: (runId: string, ownerId: string) => Promise<number>;
  readonly lifecycle = {
    runStatus: async (runId: string, ownerId: string, options: RunStatusOptions = {}) => {
      const run = this.#run(runId); if (run.guestId !== ownerId) throw new RangeError("run does not exist"); this.#releaseExpired(runId);
      const limit = Math.min(options.limit ?? 100, 100), all = this.#activeJobs(runId).sort((a, b) => a.jobId.localeCompare(b.jobId));
      const after = options.cursor ? JSON.parse(Buffer.from(options.cursor, "base64url").toString())["job"] : "";
      if (options.cursor && JSON.parse(Buffer.from(options.cursor, "base64url").toString()).runId !== runId) throw new RangeError("cursor belongs to another run");
      const rows = all.filter(job => job.jobId > after), items = rows.slice(0, limit), hasMore = rows.length > limit;
      return { outstandingLeases: items.map(job => ({ jobId: job.jobId, interval: { startId: job.start.toString(), endId: job.end.toString() },
        generation: job.generation.toString(), expiresAt: new Date(job.expiresAtMs).toISOString() })),
        outstandingUnits: all.length, outstandingCandidates: all.reduce((sum, job) => sum + job.end - job.start, 0n).toString(),
        submittedCandidates: [...this.receipts.values()].filter(receipt => receipt.runId === runId).reduce((sum, receipt) => sum + BigInt(receipt.result.interval.endId) - BigInt(receipt.result.interval.startId), 0n).toString(),
        nextCursor: hasMore ? Buffer.from(JSON.stringify({ runId, job: items.at(-1).jobId })).toString("base64url") : null };
    },
    pauseRun: async (runId: string, ownerId: string) => { const run = this.#run(runId); if (run.guestId !== ownerId) throw new RangeError("run does not exist"); run.state = "paused"; return run; },
    resumeRun: async (runId: string, ownerId: string) => { const run = this.#run(runId); if (run.guestId !== ownerId) throw new RangeError("run does not exist"); run.state = "active"; return { run, returnedCount: 0, nextCursor: null }; },
    stopRun: async (runId: string, ownerId: string) => { const run = this.#run(runId); if (run.guestId !== ownerId) throw new RangeError("run does not exist");
      for (const job of this.#activeJobs(runId)) { job.state = "ready"; }
      run.state = "stopped"; return { run, returnedCount: 0, nextCursor: null }; },
    renewLease: async (input: LeaseRenewalRequest, ownerId: string) => {
      const assignment = parseAssignedInterval(input.assignment), key = `${input.runId}\0${input.requestId}`;
      const signature = JSON.stringify([input.runId, input.requestId, assignment, input.leaseDurationMs]), prior = this.renewals.get(key);
      if (prior) { if (prior.signature !== signature) throw new RangeError("renewal request ID conflicts"); return prior.outcome; }
      const run = this.#run(input.runId); if (run.guestId !== ownerId) throw new RangeError("run does not exist");
      if (run.state === "paused") return { status: "paused" as const };
      if (run.state === "stopped") return { status: "stopped" as const };
      if (run.state === "expired") return { status: "expired" as const };
      const job = this.jobs.get(assignment.jobId);
      if (!job || job.state !== "leased" || job.generation.toString() !== assignment.lease.generation || job.token !== assignment.lease.token) return { status: "stale" as const };
      if (job.expiresAtMs <= this.now) return { status: "expired" as const };
      job.expiresAtMs = Math.min(this.now + input.leaseDurationMs, run.expiresAt ? Date.parse(run.expiresAt) : Infinity);
      const outcome = { status: "renewed" as const, assignment: this.#assign(run, job, job.expiresAtMs) };
      this.renewals.set(key, { signature, outcome }); return outcome;
    },
    recoverDueLeases: async (_limit: number, _runId?: string, _ownerId?: string) => ++this.recovered,
  };
  readonly receiptsPort = {
    receive: async (command: any) => {
      const prior = this.receipts.get(command.submissionId);
      if (prior) { if (prior.contentHash !== command.contentHash) throw new RangeError("submission conflicts with existing receipt"); return prior; }
      const assignment = parseAssignedInterval(command.assignment), job = this.jobs.get(assignment.jobId), run = this.#run(assignment.runId);
      if (!job || job.state !== "leased" || job.generation.toString() !== assignment.lease.generation || job.token !== assignment.lease.token || job.expiresAtMs <= this.now)
        throw new RangeError("stale or expired lease assignment");
      if (run.guestId !== command.ownerId) throw new RangeError("run does not exist");
      job.state = "submitted"; run.allocatedCandidates = (BigInt(run.allocatedCandidates) - job.end + job.start).toString();
      const receipt = { submissionId: command.submissionId, jobId: assignment.jobId, contentHash: command.contentHash, state: "received" as const,
        validation: "pending" as const, receivedAt: this.#date(), result: command.result, runId: run.runId };
      this.receipts.set(command.submissionId, receipt); this.byJob.set(assignment.jobId, command.submissionId);
      if (run.stopCondition.kind === "count" && BigInt(run.allocatedCandidates) >= BigInt(run.candidateAllowance) && this.#activeJobs(run.runId).length === 0) run.state = "completed";
      return receipt;
    },
  };
  readonly reads = {
    listRunReceipts: async (runId: string, options: any = {}) => this.#receiptPage(runId, options),
    listRunEvidence: async (runId: string, options: any = {}) => this.#evidencePage(runId, options),
    listEvidenceWinners: async (runId: string, submissionId: string) => {
      const receipt = this.receipts.get(submissionId); if (!receipt || receipt.runId !== runId) throw new RangeError("submission evidence does not exist for this run");
      return { items: [], nextCursor: null };
    },
    pendingIngestionCount: async (runId: string) => [...this.receipts.values()].filter(receipt => receipt.runId === runId && receipt.validation === "pending").length,
  };
  readonly port = new DynamoApplicationPort({ guestRuns: this.guestRuns as any, leases: this.leases as any, lifecycle: this.lifecycle as any,
    receipts: this.receiptsPort as any, ingestion: {} as any, reads: this.reads as any });
  async #receiptPage(runId: string, options: any) {
    const rows = [...this.receipts.values()].filter(receipt => receipt.runId === runId).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.submissionId.localeCompare(b.submissionId));
    return this.#page(runId, "receipts", rows, options, row => row);
  }
  async #evidencePage(runId: string, options: any) {
    const rows = [...this.receipts.values()].filter(receipt => receipt.runId === runId).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.submissionId.localeCompare(b.submissionId));
    return this.#page(runId, "evidence", rows, options, row => ({ submissionId: row.submissionId, intervalReported: false,
      assurance: "unselected" as const, winnerCount: 0, winners: [], winnersNextCursor: null }));
  }
  #page(runId: string, kind: string, rows: any[], options: any, map: (row: any) => any) {
    const limit = Math.min(options.limit ?? 100, 100); let after = "";
    if (options.cursor) { const cursor = JSON.parse(Buffer.from(options.cursor, "base64url").toString());
      if (cursor.runId !== runId || cursor.kind !== kind) throw new RangeError("cursor belongs to another run or list"); after = cursor.id; }
    const filtered = rows.filter(row => row.submissionId > after), page = filtered.slice(0, limit), hasMore = filtered.length > limit;
    return { items: page.map(map), nextCursor: hasMore ? Buffer.from(JSON.stringify({ runId, kind, id: page.at(-1).submissionId })).toString("base64url") : null };
  }
}

registerApplicationPortContract("DynamoApplicationPort composed fake", async (): Promise<ApplicationPortContractFixture> => {
  const store = new ComposedStoreFixture();
  return { port: store.port, ensureCampaign: campaign => { store.campaigns.set(campaign.campaignId, campaign); return campaign; },
    advanceClock: milliseconds => { store.now += milliseconds; }, close: () => {} };
});
