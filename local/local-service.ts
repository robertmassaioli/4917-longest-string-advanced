import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import {
  candidateSpaceSize,
  canonicalUnitResultBytes,
  parseAssignedInterval,
  parseCanonicalUnitResult,
  parseDecimalUint,
  UINT64_EXCLUSIVE_END,
  type AssignedInterval,
  type CanonicalUnitResult,
  type DecimalUint,
} from "../shared/domain.ts";

export interface LocalServiceOptions {
  clock?: () => number;
  idFactory?: () => string;
}

export interface GuestSession {
  guestId: string;
  createdAt: string;
}

export interface Campaign {
  campaignId: string;
  length: number;
  evaluator: { semanticsRevision: string; buildId: string };
}

export interface Run {
  runId: string;
  guestId: string;
  campaignId: string;
  candidateAllowance: DecimalUint;
  allocatedCandidates: DecimalUint;
  state: "created" | "active";
  createdAt: string;
}

export interface LeaseRequest {
  runId: string;
  requestId: string;
  requestedCandidates: DecimalUint;
  leaseDurationMs: number;
}

export interface SubmissionReceipt {
  submissionId: string;
  jobId: string;
  contentHash: string;
  state: "received";
  validation: "pending";
  receivedAt: string;
  result: CanonicalUnitResult;
}

interface CampaignRow {
  campaign_id: string;
  length: number;
  next_id: string;
  semantics_revision: string;
  build_id: string;
}

interface RunRow {
  run_id: string;
  guest_id: string;
  campaign_id: string;
  candidate_allowance: string;
  allocated_candidates: string;
  state: "created" | "active";
  created_at_ms: number;
}

interface JobRow {
  job_id: string;
  campaign_id: string;
  run_id: string;
  length: number;
  start_id: string;
  end_id: string;
  generation: string;
  lease_token: string;
  lease_expires_at_ms: number;
  state: "leased" | "submitted";
  semantics_revision: string;
  build_id: string;
}

interface LeaseRequestRow extends JobRow {
  request_generation: string;
  request_lease_token: string;
  request_expires_at_ms: number;
}

interface ReceiptRow {
  submission_id: string;
  job_id: string;
  generation: string;
  content_hash: string;
  result_json: string;
  received_at_ms: number;
}

export interface ReplayWorkItem {
  replayId: string;
  semanticsRevision: string;
  length: number;
  candidateId: string;
  claimedScore: string;
  generation: number;
  attempts: number;
  checkpoint: Buffer | null;
}

export interface ReplayResultSlice {
  status: "pending" | "halted" | "cycle" | "error";
  actualScore: string;
  steps: string;
  checkpoint?: Buffer;
}

export interface ReportEvidenceStatus {
  submissionId: string;
  intervalReported: boolean;
  assurance: "unselected";
  winners: Array<{ candidateId: string; claimedScore: string; replayState: "queued" | "running" | "replayed" | "rejected"; actualScore: string | null }>;
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

function isoTime(milliseconds: number): string {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) throw new RangeError("clock must return non-negative safe integer milliseconds");
  return new Date(milliseconds).toISOString();
}

/** Hash a normalized result manifest for stable submission idempotency. */
export function hashUnitResult(value: unknown, assignment: unknown): string {
  const canonical = parseCanonicalUnitResult(value, assignment);
  return createHash("sha256").update(canonicalUnitResultBytes(canonical), "utf8").digest("hex");
}

/**
 * Durable local domain service. It deliberately implements no auth, AWS
 * adapter, final contribution credit, or assurance policy.
 */
export class LocalDomainService {
  readonly #db: Database.Database;
  readonly #clock: () => number;
  readonly #idFactory: () => string;

  constructor(path: string, options: LocalServiceOptions = {}) {
    this.#clock = options.clock ?? Date.now;
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#db = new Database(path);
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("synchronous = FULL");
    this.#db.pragma("foreign_keys = ON");
    this.#db.pragma("busy_timeout = 5000");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS campaigns (
        campaign_id TEXT PRIMARY KEY,
        length INTEGER NOT NULL,
        next_id TEXT NOT NULL,
        semantics_revision TEXT NOT NULL,
        build_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS guests (
        guest_id TEXT PRIMARY KEY,
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS guest_sessions (
        token_hash TEXT PRIMARY KEY,
        guest_id TEXT NOT NULL REFERENCES guests(guest_id),
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        guest_id TEXT NOT NULL REFERENCES guests(guest_id),
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        candidate_allowance TEXT NOT NULL,
        allocated_candidates TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('created', 'active')),
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        job_id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        run_id TEXT NOT NULL REFERENCES runs(run_id),
        length INTEGER NOT NULL,
        start_id TEXT NOT NULL,
        end_id TEXT NOT NULL,
        generation TEXT NOT NULL,
        lease_token TEXT NOT NULL,
        lease_expires_at_ms INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('leased', 'submitted')),
        semantics_revision TEXT NOT NULL,
        build_id TEXT NOT NULL,
        CHECK (start_id <> end_id)
      );
      CREATE INDEX IF NOT EXISTS jobs_expired_by_run
        ON jobs(run_id, state, lease_expires_at_ms);
      CREATE TABLE IF NOT EXISTS lease_requests (
        run_id TEXT NOT NULL REFERENCES runs(run_id),
        request_id TEXT NOT NULL,
        job_id TEXT NOT NULL REFERENCES jobs(job_id),
        generation TEXT NOT NULL,
        lease_token TEXT NOT NULL,
        lease_expires_at_ms INTEGER NOT NULL,
        PRIMARY KEY (run_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS submission_receipts (
        submission_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL UNIQUE REFERENCES jobs(job_id),
        generation TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        received_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS outbox (
        outbox_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        dispatched_at_ms INTEGER
      );
      CREATE TABLE IF NOT EXISTS reported_intervals (
        job_id TEXT PRIMARY KEY REFERENCES jobs(job_id),
        submission_id TEXT NOT NULL UNIQUE REFERENCES submission_receipts(submission_id),
        start_id TEXT NOT NULL,
        end_id TEXT NOT NULL,
        outcomes_json TEXT NOT NULL,
        best_score TEXT,
        winner_count INTEGER NOT NULL,
        recorded_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS replay_jobs (
        replay_id TEXT PRIMARY KEY,
        semantics_revision TEXT NOT NULL,
        length INTEGER NOT NULL,
        candidate_id TEXT NOT NULL,
        claimed_score TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'replayed', 'rejected')),
        generation INTEGER NOT NULL,
        attempts INTEGER NOT NULL,
        checkpoint BLOB,
        next_attempt_at_ms INTEGER NOT NULL,
        actual_score TEXT,
        termination TEXT,
        steps TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE (semantics_revision, length, candidate_id, claimed_score)
      );
      CREATE TABLE IF NOT EXISTS submission_replay_claims (
        submission_id TEXT NOT NULL REFERENCES submission_receipts(submission_id),
        replay_id TEXT NOT NULL REFERENCES replay_jobs(replay_id),
        candidate_id TEXT NOT NULL,
        claimed_score TEXT NOT NULL,
        PRIMARY KEY (submission_id, replay_id)
      );
      CREATE TABLE IF NOT EXISTS replay_witnesses (
        replay_id TEXT PRIMARY KEY REFERENCES replay_jobs(replay_id),
        actual_score TEXT NOT NULL,
        steps TEXT NOT NULL,
        replayed_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS verified_bests (
        semantics_revision TEXT NOT NULL,
        length INTEGER NOT NULL,
        candidate_id TEXT NOT NULL,
        score TEXT NOT NULL,
        replay_id TEXT NOT NULL REFERENCES replay_jobs(replay_id),
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (semantics_revision, length)
      );
    `);
  }

  close(): void {
    this.#db.close();
  }

  createCampaign(campaign: Campaign): Campaign {
    const campaignId = requireText(campaign.campaignId, "campaignId");
    candidateSpaceSize(campaign.length);
    const semanticsRevision = requireText(campaign.evaluator?.semanticsRevision, "evaluator.semanticsRevision");
    const buildId = requireText(campaign.evaluator?.buildId, "evaluator.buildId");
    this.#db.prepare(`INSERT INTO campaigns
      (campaign_id, length, next_id, semantics_revision, build_id) VALUES (?, ?, '0', ?, ?)`)
      .run(campaignId, campaign.length, semanticsRevision, buildId);
    return { campaignId, length: campaign.length, evaluator: { semanticsRevision, buildId } };
  }

  ensureCampaign(campaign: Campaign): Campaign {
    const campaignId = requireText(campaign.campaignId, "campaignId");
    candidateSpaceSize(campaign.length);
    const semanticsRevision = requireText(campaign.evaluator?.semanticsRevision, "evaluator.semanticsRevision");
    const buildId = requireText(campaign.evaluator?.buildId, "evaluator.buildId");
    this.#db.prepare(`INSERT INTO campaigns
      (campaign_id, length, next_id, semantics_revision, build_id) VALUES (?, ?, '0', ?, ?)
      ON CONFLICT(campaign_id) DO NOTHING`)
      .run(campaignId, campaign.length, semanticsRevision, buildId);
    const existing = this.#db.prepare("SELECT * FROM campaigns WHERE campaign_id = ?").get(campaignId) as CampaignRow;
    if (existing.length !== campaign.length || existing.semantics_revision !== semanticsRevision || existing.build_id !== buildId) {
      throw new RangeError("campaign already exists with different evaluator settings");
    }
    return { campaignId, length: existing.length, evaluator: { semanticsRevision: existing.semantics_revision, buildId: existing.build_id } };
  }

  createGuest(guestId = this.#idFactory()): GuestSession {
    requireText(guestId, "guestId");
    const createdAtMs = this.#clock();
    const createdAt = isoTime(createdAtMs);
    this.#db.prepare("INSERT INTO guests (guest_id, created_at_ms) VALUES (?, ?)").run(guestId, createdAtMs);
    return { guestId, createdAt };
  }

  /** Persist only a server-generated token hash, never the cookie token itself. */
  createGuestSession(tokenHash: string, guestId = this.#idFactory()): GuestSession {
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) throw new TypeError("tokenHash must be lowercase SHA-256 hex");
    requireText(guestId, "guestId");
    const createdAtMs = this.#clock();
    const createdAt = isoTime(createdAtMs);
    this.#db.transaction(() => {
      this.#db.prepare("INSERT INTO guests (guest_id, created_at_ms) VALUES (?, ?)").run(guestId, createdAtMs);
      this.#db.prepare("INSERT INTO guest_sessions (token_hash, guest_id, created_at_ms) VALUES (?, ?, ?)")
        .run(tokenHash, guestId, createdAtMs);
    }).immediate();
    return { guestId, createdAt };
  }

  guestForTokenHash(tokenHash: string): string | undefined {
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) return undefined;
    const row = this.#db.prepare("SELECT guest_id FROM guest_sessions WHERE token_hash = ?").get(tokenHash) as { guest_id: string } | undefined;
    return row?.guest_id;
  }

  /** Creating a run only records its allowance; no work is leased or started. */
  createRun(input: { runId: string; guestId: string; campaignId: string; candidateAllowance: DecimalUint }): Run {
    const runId = requireText(input.runId, "runId");
    const guestId = requireText(input.guestId, "guestId");
    const campaignId = requireText(input.campaignId, "campaignId");
    const campaign = this.#db.prepare("SELECT * FROM campaigns WHERE campaign_id = ?").get(campaignId) as CampaignRow | undefined;
    if (!campaign) throw new RangeError("campaign does not exist");
    const allowance = parseDecimalUint(input.candidateAllowance, "candidateAllowance", candidateSpaceSize(campaign.length));
    if (allowance === 0n) throw new RangeError("candidateAllowance must be positive");
    const createdAtMs = this.#clock();
    const createdAt = isoTime(createdAtMs);
    this.#db.prepare(`INSERT INTO runs
      (run_id, guest_id, campaign_id, candidate_allowance, allocated_candidates, state, created_at_ms)
      VALUES (?, ?, ?, ?, '0', 'created', ?)`)
      .run(runId, guestId, campaignId, allowance.toString(), createdAtMs);
    return {
      runId, guestId, campaignId, candidateAllowance: allowance.toString(), allocatedCandidates: "0",
      state: "created", createdAt,
    };
  }

  getRun(runId: string): Run | undefined {
    const row = this.#db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as RunRow | undefined;
    if (!row) return undefined;
    return {
      runId: row.run_id,
      guestId: row.guest_id,
      campaignId: row.campaign_id,
      candidateAllowance: row.candidate_allowance,
      allocatedCandidates: row.allocated_candidates,
      state: row.state,
      createdAt: isoTime(row.created_at_ms),
    };
  }

  lease(input: LeaseRequest): AssignedInterval | null {
    const runId = requireText(input.runId, "runId");
    const requestId = requireText(input.requestId, "requestId");
    const requested = parseDecimalUint(input.requestedCandidates, "requestedCandidates", UINT64_EXCLUSIVE_END);
    if (requested === 0n) throw new RangeError("requestedCandidates must be positive");
    if (!Number.isSafeInteger(input.leaseDurationMs) || input.leaseDurationMs <= 0) {
      throw new RangeError("leaseDurationMs must be a positive safe integer");
    }
    const now = this.#clock();
    isoTime(now);
    const expiresAtMs = now + input.leaseDurationMs;
    isoTime(expiresAtMs);

    return this.#db.transaction((): AssignedInterval | null => {
      const priorRequest = this.#db.prepare(`SELECT j.*, r.generation AS request_generation,
        r.lease_token AS request_lease_token, r.lease_expires_at_ms AS request_expires_at_ms FROM lease_requests r
        JOIN jobs j ON j.job_id = r.job_id WHERE r.run_id = ? AND r.request_id = ?`).get(runId, requestId) as JobRow | undefined;
      if (priorRequest) {
        const request = priorRequest as LeaseRequestRow;
        // A retry returns the immutable assignment issued for this request,
        // even after another request has reclaimed the expired job.
        return this.#assignment({
          ...request,
          generation: request.request_generation,
          lease_token: request.request_lease_token,
          lease_expires_at_ms: request.request_expires_at_ms,
        });
      }

      const run = this.#db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as RunRow | undefined;
      if (!run) throw new RangeError("run does not exist");
      const campaign = this.#db.prepare("SELECT * FROM campaigns WHERE campaign_id = ?").get(run.campaign_id) as CampaignRow;
      const expiredJob = this.#db.prepare(`SELECT * FROM jobs
        WHERE run_id = ? AND state = 'leased' AND lease_expires_at_ms <= ?
        ORDER BY rowid LIMIT 1`).get(runId, now) as JobRow | undefined;
      if (expiredJob) {
        const generation = (BigInt(expiredJob.generation) + 1n).toString();
        const token = this.#idFactory();
        this.#db.prepare(`UPDATE jobs SET generation = ?, lease_token = ?, lease_expires_at_ms = ?
          WHERE job_id = ? AND generation = ? AND state = 'leased'`)
          .run(generation, token, expiresAtMs, expiredJob.job_id, expiredJob.generation);
        this.#db.prepare(`INSERT INTO lease_requests
          (run_id, request_id, job_id, generation, lease_token, lease_expires_at_ms) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(runId, requestId, expiredJob.job_id, generation, token, expiresAtMs);
        const renewed = { ...expiredJob, generation, lease_token: token, lease_expires_at_ms: expiresAtMs };
        return this.#assignment(renewed);
      }

      const allocated = BigInt(run.allocated_candidates);
      const allowance = BigInt(run.candidate_allowance);
      const remainingAllowance = allowance - allocated;
      const campaignEnd = candidateSpaceSize(campaign.length);
      const campaignCursor = BigInt(campaign.next_id);
      const remainingCampaign = campaignEnd - campaignCursor;
      if (remainingAllowance <= 0n || remainingCampaign <= 0n) return null;
      const amount = [requested, remainingAllowance, remainingCampaign].reduce((a, b) => a < b ? a : b);
      const end = campaignCursor + amount;
      const job: JobRow = {
        job_id: this.#idFactory(),
        campaign_id: campaign.campaign_id,
        run_id: run.run_id,
        length: campaign.length,
        start_id: campaignCursor.toString(),
        end_id: end.toString(),
        generation: "1",
        lease_token: this.#idFactory(),
        lease_expires_at_ms: expiresAtMs,
        state: "leased",
        semantics_revision: campaign.semantics_revision,
        build_id: campaign.build_id,
      };
      this.#db.prepare(`INSERT INTO jobs
        (job_id, campaign_id, run_id, length, start_id, end_id, generation, lease_token,
         lease_expires_at_ms, state, semantics_revision, build_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'leased', ?, ?)`)
        .run(job.job_id, job.campaign_id, job.run_id, job.length, job.start_id, job.end_id, job.generation,
          job.lease_token, job.lease_expires_at_ms, job.semantics_revision, job.build_id);
      this.#db.prepare("UPDATE campaigns SET next_id = ? WHERE campaign_id = ? AND next_id = ?")
        .run(end.toString(), campaign.campaign_id, campaign.next_id);
      this.#db.prepare("UPDATE runs SET allocated_candidates = ?, state = 'active' WHERE run_id = ?")
        .run((allocated + amount).toString(), run.run_id);
      this.#db.prepare(`INSERT INTO lease_requests
        (run_id, request_id, job_id, generation, lease_token, lease_expires_at_ms) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(runId, requestId, job.job_id, job.generation, job.lease_token, job.lease_expires_at_ms);
      return this.#assignment(job);
    }).immediate();
  }

  submit(input: {
    submissionId: string;
    assignment: unknown;
    result: unknown;
    contentHash: string;
  }): SubmissionReceipt {
    const submissionId = requireText(input.submissionId, "submissionId");
    if (!/^[a-f0-9]{64}$/.test(input.contentHash)) throw new TypeError("contentHash must be lowercase SHA-256 hex");
    const assignment = parseAssignedInterval(input.assignment);
    const result = parseCanonicalUnitResult(input.result, assignment);
    const expectedHash = hashUnitResult(input.result, assignment);
    if (input.contentHash !== expectedHash) throw new RangeError("contentHash does not match the canonical result manifest");
    const resultJson = JSON.stringify(result);
    const now = this.#clock();
    const receivedAt = isoTime(now);

    return this.#db.transaction((): SubmissionReceipt => {
      const existing = this.#db.prepare("SELECT * FROM submission_receipts WHERE submission_id = ?")
        .get(submissionId) as ReceiptRow | undefined;
      if (existing) {
        if (existing.content_hash !== input.contentHash || existing.job_id !== assignment.jobId || existing.generation !== assignment.lease.generation) {
          throw new RangeError("submissionId already exists with conflicting content or identity");
        }
        return this.#receipt(existing);
      }

      const job = this.#db.prepare(`SELECT j.*, c.semantics_revision AS semantics_revision,
        c.build_id AS build_id FROM jobs j JOIN campaigns c ON c.campaign_id = j.campaign_id
        WHERE j.job_id = ?`).get(assignment.jobId) as JobRow | undefined;
      if (!job || job.campaign_id !== assignment.campaignId || job.run_id !== assignment.runId ||
          job.length !== assignment.length || job.start_id !== assignment.interval.startId || job.end_id !== assignment.interval.endId ||
          job.generation !== assignment.lease.generation || job.lease_token !== assignment.lease.token ||
          isoTime(job.lease_expires_at_ms) !== assignment.lease.expiresAt ||
          job.semantics_revision !== assignment.evaluator.semanticsRevision || job.build_id !== assignment.evaluator.buildId) {
        throw new RangeError("assignment is stale or does not match the leased job");
      }
      if (job.lease_expires_at_ms <= now) throw new RangeError("assignment lease has expired");
      if (job.state !== "leased") throw new RangeError("job already has a submission receipt");

      const receiptRow: ReceiptRow = {
        submission_id: submissionId,
        job_id: job.job_id,
        generation: job.generation,
        content_hash: input.contentHash,
        result_json: resultJson,
        received_at_ms: now,
      };
      this.#db.prepare(`INSERT INTO submission_receipts
        (submission_id, job_id, generation, content_hash, result_json, received_at_ms)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(receiptRow.submission_id, receiptRow.job_id, receiptRow.generation, receiptRow.content_hash,
          receiptRow.result_json, receiptRow.received_at_ms);
      this.#db.prepare("UPDATE jobs SET state = 'submitted' WHERE job_id = ? AND generation = ? AND state = 'leased'")
        .run(job.job_id, job.generation);
      const outboxId = `ingest:${submissionId}`;
      const payload = JSON.stringify({ submissionId, jobId: job.job_id });
      this.#db.prepare(`INSERT INTO outbox (outbox_id, kind, payload_json, created_at_ms)
        VALUES (?, 'ingest-submission', ?, ?)`)
        .run(outboxId, payload, now);
      return this.#receipt(receiptRow, receivedAt);
    }).immediate();
  }

  getReceipt(submissionId: string): SubmissionReceipt | undefined {
    const row = this.#db.prepare("SELECT * FROM submission_receipts WHERE submission_id = ?")
      .get(submissionId) as ReceiptRow | undefined;
    return row ? this.#receipt(row) : undefined;
  }

  /** Expand one immutable received receipt into a report row and deduplicated replay jobs. */
  ingestOne(submissionIdValue: string): ReportEvidenceStatus {
    const submissionId = requireText(submissionIdValue, "submissionId");
    return this.#db.transaction((): ReportEvidenceStatus => {
      const receipt = this.#db.prepare("SELECT * FROM submission_receipts WHERE submission_id = ?")
        .get(submissionId) as ReceiptRow | undefined;
      if (!receipt) throw new RangeError("submission receipt does not exist");
      const job = this.#db.prepare(`SELECT j.*, c.semantics_revision AS semantics_revision,
        c.build_id AS build_id FROM jobs j JOIN campaigns c ON c.campaign_id = j.campaign_id
        WHERE j.job_id = ?`).get(receipt.job_id) as JobRow | undefined;
      if (!job || receipt.generation !== job.generation || job.state !== "submitted") {
        throw new RangeError("receipt no longer matches its immutable submitted assignment");
      }
      const assignment = this.#assignment(job);
      const stored = JSON.parse(receipt.result_json) as CanonicalUnitResult;
      const { validation: _validation, ...reportedResult } = stored;
      const canonical = parseCanonicalUnitResult(reportedResult, assignment);
      const expectedStored = JSON.stringify({ ...canonical, validation: stored.validation });
      if (receipt.result_json !== expectedStored || hashUnitResult(reportedResult, assignment) !== receipt.content_hash) {
        throw new RangeError("stored receipt canonical content or hash failed ingestion recheck");
      }

      const recordedAt = this.#clock();
      const existingReport = this.#db.prepare("SELECT * FROM reported_intervals WHERE job_id = ?")
        .get(job.job_id) as { submission_id: string; start_id: string; end_id: string; outcomes_json: string; best_score: string | null; winner_count: number } | undefined;
      if (existingReport) {
        if (existingReport.submission_id !== submissionId || existingReport.start_id !== canonical.interval.startId ||
            existingReport.end_id !== canonical.interval.endId || existingReport.outcomes_json !== JSON.stringify(canonical.outcomes) ||
            existingReport.best_score !== canonical.bestScore || existingReport.winner_count !== canonical.winners.length) {
          throw new RangeError("reported interval conflicts with the immutable receipt");
        }
      } else {
        this.#db.prepare(`INSERT INTO reported_intervals
          (job_id, submission_id, start_id, end_id, outcomes_json, best_score, winner_count, recorded_at_ms)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(job.job_id, submissionId, canonical.interval.startId, canonical.interval.endId,
            JSON.stringify(canonical.outcomes), canonical.bestScore, canonical.winners.length, recordedAt);
      }

      for (const winner of canonical.winners) {
        this.#db.prepare(`INSERT OR IGNORE INTO replay_jobs
          (replay_id, semantics_revision, length, candidate_id, claimed_score, state, generation,
           attempts, checkpoint, next_attempt_at_ms, created_at_ms, updated_at_ms)
          VALUES (?, ?, ?, ?, ?, 'queued', 0, 0, NULL, ?, ?, ?)`)
          .run(this.#idFactory(), job.semantics_revision, job.length, winner.id, winner.score,
            recordedAt, recordedAt, recordedAt);
        const replay = this.#db.prepare(`SELECT replay_id, state FROM replay_jobs
          WHERE semantics_revision = ? AND length = ? AND candidate_id = ? AND claimed_score = ?`)
          .get(job.semantics_revision, job.length, winner.id, winner.score) as { replay_id: string; state: string };
        this.#db.prepare(`INSERT OR IGNORE INTO submission_replay_claims
          (submission_id, replay_id, candidate_id, claimed_score) VALUES (?, ?, ?, ?)`)
          .run(submissionId, replay.replay_id, winner.id, winner.score);
        this.#db.prepare(`INSERT OR IGNORE INTO outbox (outbox_id, kind, payload_json, created_at_ms)
          VALUES (?, 'replay-winner', ?, ?)`)
          .run(`replay:${replay.replay_id}`, JSON.stringify({ replayId: replay.replay_id }), recordedAt);
      }
      this.#db.prepare(`UPDATE outbox SET dispatched_at_ms = ?
        WHERE outbox_id = ? AND kind = 'ingest-submission' AND dispatched_at_ms IS NULL`)
        .run(recordedAt, `ingest:${submissionId}`);
      return this.#reportEvidence(submissionId);
    }).immediate();
  }

  reportEvidence(submissionId: string): ReportEvidenceStatus {
    return this.#reportEvidence(requireText(submissionId, "submissionId"));
  }

  listRunEvidence(runId: string): ReportEvidenceStatus[] {
    const rows = this.#db.prepare(`SELECT submission_id FROM submission_receipts r
      JOIN jobs j ON j.job_id = r.job_id WHERE j.run_id = ? ORDER BY r.received_at_ms, r.rowid`)
      .all(requireText(runId, "runId")) as Array<{ submission_id: string }>;
    return rows.map(row => this.#reportEvidence(row.submission_id));
  }

  #reportEvidence(submissionId: string): ReportEvidenceStatus {
    const report = this.#db.prepare(`SELECT 1 FROM reported_intervals WHERE submission_id = ?`).get(submissionId);
    const winners = this.#db.prepare(`SELECT c.candidate_id, c.claimed_score, r.state, r.actual_score
      FROM submission_replay_claims c JOIN replay_jobs r ON r.replay_id = c.replay_id
      WHERE c.submission_id = ? ORDER BY length(c.candidate_id), c.candidate_id`)
      .all(submissionId) as Array<{ candidate_id: string; claimed_score: string; state: "queued" | "running" | "replayed" | "rejected"; actual_score: string | null }>;
    return {
      submissionId,
      intervalReported: report !== undefined,
      assurance: "unselected",
      winners: winners.map(winner => ({ candidateId: winner.candidate_id, claimedScore: winner.claimed_score,
        replayState: winner.state, actualScore: winner.actual_score })),
    };
  }

  listRunReceipts(runId: string): SubmissionReceipt[] {
    const rows = this.#db.prepare(`SELECT r.* FROM submission_receipts r
      JOIN jobs j ON j.job_id = r.job_id WHERE j.run_id = ? ORDER BY r.received_at_ms, r.rowid`)
      .all(runId) as ReceiptRow[];
    return rows.map(row => this.#receipt(row));
  }

  pendingIngestionCount(runId: string): number {
    const row = this.#db.prepare(`SELECT COUNT(*) AS count FROM outbox o
      JOIN submission_receipts r ON json_extract(o.payload_json, '$.submissionId') = r.submission_id
      JOIN jobs j ON j.job_id = r.job_id
      WHERE j.run_id = ? AND o.kind = 'ingest-submission' AND o.dispatched_at_ms IS NULL`)
      .get(runId) as { count: number };
    return row.count;
  }

  pendingOutbox(): Array<{ outboxId: string; kind: string; payload: unknown }> {
    const rows = this.#db.prepare(`SELECT outbox_id, kind, payload_json FROM outbox
      WHERE dispatched_at_ms IS NULL ORDER BY rowid`).all() as Array<{ outbox_id: string; kind: string; payload_json: string }>;
    return rows.map(row => ({ outboxId: row.outbox_id, kind: row.kind, payload: JSON.parse(row.payload_json) as unknown }));
  }

  recoverInterruptedReplays(): number {
    const now = this.#clock();
    const result = this.#db.prepare(`UPDATE replay_jobs SET state = 'queued', generation = generation + 1,
      next_attempt_at_ms = ?, updated_at_ms = ? WHERE state = 'running'`).run(now, now);
    return result.changes;
  }

  claimReplayOne(): ReplayWorkItem | undefined {
    const now = this.#clock();
    return this.#db.transaction((): ReplayWorkItem | undefined => {
      const row = this.#db.prepare(`SELECT * FROM replay_jobs WHERE state = 'queued' AND next_attempt_at_ms <= ?
        ORDER BY created_at_ms, replay_id LIMIT 1`).get(now) as {
          replay_id: string; semantics_revision: string; length: number; candidate_id: string;
          claimed_score: string; generation: number; attempts: number; checkpoint: Buffer | null;
        } | undefined;
      if (!row) return undefined;
      const generation = row.generation + 1;
      this.#db.prepare(`UPDATE replay_jobs SET state = 'running', generation = ?, attempts = attempts + 1,
        updated_at_ms = ? WHERE replay_id = ? AND state = 'queued' AND generation = ?`)
        .run(generation, now, row.replay_id, row.generation);
      this.#db.prepare(`UPDATE outbox SET dispatched_at_ms = ? WHERE outbox_id = ? AND dispatched_at_ms IS NULL`)
        .run(now, `replay:${row.replay_id}`);
      return { replayId: row.replay_id, semanticsRevision: row.semantics_revision, length: row.length,
        candidateId: row.candidate_id, claimedScore: row.claimed_score, generation, attempts: row.attempts + 1,
        checkpoint: row.checkpoint };
    }).immediate();
  }

  recordReplaySlice(work: ReplayWorkItem, slice: ReplayResultSlice): "pending" | "replayed" | "rejected" {
    const status = slice.status;
    const actualScore = parseDecimalUint(slice.actualScore, "actualScore").toString();
    const steps = parseDecimalUint(slice.steps, "steps", UINT64_EXCLUSIVE_END).toString();
    const now = this.#clock();
    return this.#db.transaction((): "pending" | "replayed" | "rejected" => {
      const current = this.#db.prepare("SELECT * FROM replay_jobs WHERE replay_id = ?").get(work.replayId) as
        { state: string; generation: number; semantics_revision: string; length: number; candidate_id: string; claimed_score: string } | undefined;
      if (!current || current.state !== "running" || current.generation !== work.generation ||
          current.semantics_revision !== work.semanticsRevision || current.length !== work.length ||
          current.candidate_id !== work.candidateId || current.claimed_score !== work.claimedScore) {
        throw new RangeError("replay worker result is stale or does not match its generation-fenced job");
      }
      if (status === "pending") {
        if (!slice.checkpoint || slice.checkpoint.length === 0) throw new RangeError("pending replay requires a versioned checkpoint");
        this.#db.prepare(`UPDATE replay_jobs SET state = 'queued', checkpoint = ?, next_attempt_at_ms = ?, updated_at_ms = ?
          WHERE replay_id = ? AND generation = ? AND state = 'running'`)
          .run(slice.checkpoint, now, now, work.replayId, work.generation);
        return "pending";
      }

      const verified = status === "halted" && actualScore === work.claimedScore;
      this.#db.prepare(`UPDATE replay_jobs SET state = ?, checkpoint = NULL, actual_score = ?, termination = ?,
        steps = ?, updated_at_ms = ? WHERE replay_id = ? AND generation = ? AND state = 'running'`)
        .run(verified ? "replayed" : "rejected", actualScore, status, steps, now, work.replayId, work.generation);
      if (verified) {
        this.#db.prepare(`INSERT OR IGNORE INTO replay_witnesses (replay_id, actual_score, steps, replayed_at_ms)
          VALUES (?, ?, ?, ?)`)
          .run(work.replayId, actualScore, steps, now);
        const best = this.#db.prepare(`SELECT candidate_id, score FROM verified_bests
          WHERE semantics_revision = ? AND length = ?`)
          .get(work.semanticsRevision, work.length) as { candidate_id: string; score: string } | undefined;
        if (!best || BigInt(actualScore) > BigInt(best.score) ||
            (actualScore === best.score && BigInt(work.candidateId) < BigInt(best.candidate_id))) {
          this.#db.prepare(`INSERT INTO verified_bests
            (semantics_revision, length, candidate_id, score, replay_id, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(semantics_revision, length) DO UPDATE SET candidate_id = excluded.candidate_id,
              score = excluded.score, replay_id = excluded.replay_id, updated_at_ms = excluded.updated_at_ms`)
            .run(work.semanticsRevision, work.length, work.candidateId, actualScore, work.replayId, now);
        }
        return "replayed";
      }
      return "rejected";
    }).immediate();
  }

  retryReplay(work: ReplayWorkItem): void {
    const now = this.#clock();
    const delay = Math.min(60_000, 250 * (2 ** Math.min(work.attempts, 8)));
    const changed = this.#db.prepare(`UPDATE replay_jobs SET state = 'queued', next_attempt_at_ms = ?, updated_at_ms = ?
      WHERE replay_id = ? AND state = 'running' AND generation = ?`)
      .run(now + delay, now, work.replayId, work.generation).changes;
    if (changed !== 1) throw new RangeError("cannot retry a stale replay worker generation");
  }

  verifiedBest(semanticsRevision: string, length: number): { candidateId: string; score: string } | undefined {
    const row = this.#db.prepare(`SELECT candidate_id, score FROM verified_bests WHERE semantics_revision = ? AND length = ?`)
      .get(semanticsRevision, length) as { candidate_id: string; score: string } | undefined;
    return row ? { candidateId: row.candidate_id, score: row.score } : undefined;
  }

  #assignment(job: JobRow): AssignedInterval {
    const assigned = {
      protocolVersion: 1,
      kind: "assigned-interval",
      jobId: job.job_id,
      campaignId: job.campaign_id,
      runId: job.run_id,
      length: job.length,
      interval: { startId: job.start_id, endId: job.end_id },
      lease: {
        generation: job.generation,
        token: job.lease_token,
        expiresAt: isoTime(job.lease_expires_at_ms),
      },
      evaluator: { semanticsRevision: job.semantics_revision, buildId: job.build_id },
    };
    return parseAssignedInterval(assigned);
  }

  #receipt(row: ReceiptRow, receivedAt = isoTime(row.received_at_ms)): SubmissionReceipt {
    return {
      submissionId: row.submission_id,
      jobId: row.job_id,
      contentHash: row.content_hash,
      state: "received",
      validation: "pending",
      receivedAt,
      result: JSON.parse(row.result_json) as CanonicalUnitResult,
    };
  }
}
