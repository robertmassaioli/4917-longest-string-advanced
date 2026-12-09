import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { FileObjectStore } from "../stores/file-object-store.ts";
import { MAX_REPLAY_CHECKPOINT_BYTES } from "../replay/replay-limits.ts";
import { validateObjectRef, type ObjectRef, type ObjectStore } from "../../../../coordinator/core/object-store.ts";
import {
  candidateSpaceSize,
  candidatePrefixRangeEnd,
  CANDIDATE_RANGE_SIZE,
  canonicalUnitResultBytes,
  parseAssignedInterval,
  parseCanonicalUnitResult,
  parseDecimalUint,
  UINT64_EXCLUSIVE_END,
  UINT64_MAX,
  type AssignedInterval,
  type CanonicalUnitResult,
} from "../../../../shared/domain.ts";
import type {
  ApplicationPort,
  Campaign,
  CreateRunInput,
  EvidenceWinnerPage,
  GuestSession,
  LeaseOutcome,
  LeaseRenewalOutcome,
  LeaseRenewalRequest,
  LeaseRequest,
  ReportEvidenceStatus,
  RunEvidenceSummary,
  RunEvidencePage,
  RunListOptions,
  Run,
  RunReceiptPage,
  RunStatus,
  RunStatusOptions,
  RunStopCondition,
  SubmissionReceipt,
  SubmitUnitResultInput,
} from "../../../../coordinator/core/contracts.ts";
import type { ReceiptCommand, ReceiptStore } from "../../../../coordinator/core/receipt-store.ts";
import { normalizeRunCreateInput } from "../../../../coordinator/core/run-input.ts";
import { generalizeCertifiedSuffixRange } from "../../../../coordinator/core/certified-suffix-generalizer.ts";

export type {
  Campaign,
  CreateRunInput,
  GuestSession,
  LeaseOutcome,
  LeaseRenewalOutcome,
  LeaseRenewalRequest,
  LeaseRequest,
  ReportEvidenceStatus,
  Run,
  RunStatus,
  RunStopCondition,
  SubmissionReceipt,
  SubmitUnitResultInput,
} from "../../../../coordinator/core/contracts.ts";

export interface LocalServiceOptions {
  clock?: () => number;
  idFactory?: () => string;
  objectStore?: ObjectStore;
}

interface CampaignRow {
  campaign_id: string;
  length: number;
  next_id: string;
  semantics_revision: string;
  build_id: string;
  dispatch_paused: number;
  dispatch_reason: string | null;
  dispatch_changed_at_ms: number | null;
  dispatch_changed_by: string | null;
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

interface RunLifecycleRow {
  run_id: string;
  state: Run["state"];
  stop_condition: RunStopCondition["kind"];
  duration_ms: number | null;
  deadline_at_ms: number | null;
  expires_at_ms: number | null;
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
  reservation_owner_id: string | null;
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
  failureCount: number;
  checkpoint: Buffer | null;
  checkpointRef: ObjectRef | null;
  checkpointRevision: number;
  leaseToken: string;
  leaseExpiresAtMs: number;
}

export interface ReplayResultSlice {
  status: "pending" | "halted" | "cycle" | "error";
  actualScore: string;
  steps: string;
  checkpoint?: Buffer;
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

function isoTime(milliseconds: number): string {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) throw new RangeError("clock must return non-negative safe integer milliseconds");
  return new Date(milliseconds).toISOString();
}

function statusPageLimit(value: number | undefined): number {
  if (value === undefined) return 100;
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("run status page size must be a positive safe integer");
  return Math.min(value, 100);
}

function encodeRunStatusCursor(runId: string, lastJobId: string): string {
  return Buffer.from(JSON.stringify({ v: 1, runId, lastJobId }), "utf8").toString("base64url");
}

function decodeRunStatusCursor(runId: string, cursor: string): string {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    if (parsed.v !== 1 || parsed.runId !== runId || typeof parsed.lastJobId !== "string" || !parsed.lastJobId)
      throw new Error();
    return parsed.lastJobId;
  } catch {
    throw new RangeError("run status cursor is invalid or belongs to another run");
  }
}

function runListLimit(value: number | undefined): number {
  if (value === undefined) return 100;
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("run list page size must be a positive safe integer");
  return Math.min(value, 100);
}
function encodeRunListCursor(runId: string, kind: "receipts" | "evidence", receivedAtMs: number, submissionId: string): string {
  return Buffer.from(JSON.stringify({ v: 1, runId, kind, receivedAtMs, submissionId }), "utf8").toString("base64url");
}
function decodeRunListCursor(runId: string, kind: "receipts" | "evidence", cursor?: string): { receivedAtMs: number; submissionId: string } | undefined {
  if (cursor === undefined) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    if (parsed.v !== 1 || parsed.runId !== runId || parsed.kind !== kind || !Number.isSafeInteger(parsed.receivedAtMs) ||
        typeof parsed.submissionId !== "string" || !parsed.submissionId) throw new Error();
    return { receivedAtMs: parsed.receivedAtMs as number, submissionId: parsed.submissionId };
  } catch { throw new RangeError("run list cursor is invalid or belongs to another run/list"); }
}
function encodeEvidenceWinnersCursor(submissionId: string, candidateId: string): string {
  return Buffer.from(JSON.stringify({ v: 1, submissionId, candidateId }), "utf8").toString("base64url");
}
function decodeEvidenceWinnersCursor(submissionId: string, cursor?: string): string | undefined {
  if (cursor === undefined) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    if (parsed.v !== 1 || parsed.submissionId !== submissionId || typeof parsed.candidateId !== "string" || !parsed.candidateId) throw new Error();
    return parsed.candidateId;
  } catch { throw new RangeError("evidence winner cursor is invalid or belongs to another submission"); }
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
export class LocalDomainService implements ApplicationPort, ReceiptStore {
  readonly #db: Database.Database;
  readonly #clock: () => number;
  readonly #idFactory: () => string;
  readonly #objectStore: ObjectStore;

  constructor(path: string, options: LocalServiceOptions = {}) {
    this.#clock = options.clock ?? Date.now;
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#objectStore = options.objectStore ?? new FileObjectStore(`${path}.objects`);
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
        build_id TEXT NOT NULL,
        dispatch_paused INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_paused IN (0, 1)),
        dispatch_reason TEXT,
        dispatch_changed_at_ms INTEGER,
        dispatch_changed_by TEXT
      );
      CREATE TABLE IF NOT EXISTS campaign_admin_events (
        event_id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        actor_account_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('paused', 'resumed')),
        reason TEXT NOT NULL,
        occurred_at_ms INTEGER NOT NULL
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
        reservation_owner_id TEXT,
        CHECK (start_id <> end_id)
      );
      CREATE INDEX IF NOT EXISTS jobs_expired_by_run
        ON jobs(run_id, state, lease_expires_at_ms);
      CREATE INDEX IF NOT EXISTS jobs_outstanding_by_run
        ON jobs(run_id, state, job_id);
      CREATE INDEX IF NOT EXISTS jobs_outstanding_global
        ON jobs(state, run_id, job_id);
      CREATE TABLE IF NOT EXISTS run_lifecycle (
        run_id TEXT PRIMARY KEY REFERENCES runs(run_id),
        state TEXT NOT NULL CHECK (state IN ('created', 'active', 'paused', 'stopped', 'expired', 'completed')),
        stop_condition TEXT NOT NULL CHECK (stop_condition IN ('manual', 'count', 'duration', 'deadline')),
        duration_ms INTEGER,
        deadline_at_ms INTEGER,
        expires_at_ms INTEGER,
        outstanding_units INTEGER NOT NULL DEFAULT 0,
        outstanding_candidates TEXT NOT NULL DEFAULT '0'
      );
      CREATE INDEX IF NOT EXISTS jobs_expired_global
        ON jobs(state, lease_expires_at_ms, job_id);
      CREATE TABLE IF NOT EXISTS returned_jobs (
        job_id TEXT PRIMARY KEY REFERENCES jobs(job_id),
        returned_at_ms INTEGER NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('expired', 'stopped', 'run-expired'))
      );
      CREATE TABLE IF NOT EXISTS ready_intervals (
        ready_id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        start_id TEXT NOT NULL,
        end_id TEXT NOT NULL,
        generation TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ready_intervals_by_campaign
        ON ready_intervals(campaign_id, created_at_ms, ready_id);
      CREATE TABLE IF NOT EXISTS certified_suffix_ranges (
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        start_id TEXT NOT NULL,
        end_id TEXT NOT NULL,
        representative_id TEXT NOT NULL,
        candidate_count TEXT NOT NULL,
        proof_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        score TEXT NOT NULL,
        recorded_at_ms INTEGER NOT NULL,
        PRIMARY KEY (campaign_id, start_id)
      );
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
      CREATE INDEX IF NOT EXISTS submission_receipts_by_job_received
        ON submission_receipts(job_id, received_at_ms, submission_id);
      CREATE TABLE IF NOT EXISTS outbox (
        outbox_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        dispatched_at_ms INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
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
        failure_count INTEGER NOT NULL DEFAULT 0,
        ready_order INTEGER NOT NULL DEFAULT 0,
        checkpoint BLOB,
        checkpoint_ref_json TEXT,
        checkpoint_revision INTEGER NOT NULL DEFAULT 0,
        next_attempt_at_ms INTEGER NOT NULL,
        execution_lease_token TEXT,
        execution_lease_expires_at_ms INTEGER,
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
    const campaignColumns = this.#db.prepare("PRAGMA table_info(campaigns)").all() as Array<{ name: string }>;
    for (const [name, definition] of [["dispatch_paused", "INTEGER NOT NULL DEFAULT 0"], ["dispatch_reason", "TEXT"],
      ["dispatch_changed_at_ms", "INTEGER"], ["dispatch_changed_by", "TEXT"]]) {
      if (!campaignColumns.some(column => column.name === name)) this.#db.exec(`ALTER TABLE campaigns ADD COLUMN ${name} ${definition}`);
    }
    const jobColumns = this.#db.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>;
    if (!jobColumns.some(column => column.name === "reservation_owner_id")) {
      this.#db.exec("ALTER TABLE jobs ADD COLUMN reservation_owner_id TEXT");
    }
    this.#db.exec("CREATE INDEX IF NOT EXISTS jobs_outstanding_by_reservation_owner ON jobs(reservation_owner_id, state, job_id)");
    const replayColumns = this.#db.prepare("PRAGMA table_info(replay_jobs)").all() as Array<{ name: string }>;
    if (!replayColumns.some(column => column.name === "execution_lease_token")) {
      this.#db.exec("ALTER TABLE replay_jobs ADD COLUMN execution_lease_token TEXT");
    }
    if (!replayColumns.some(column => column.name === "execution_lease_expires_at_ms")) {
      this.#db.exec("ALTER TABLE replay_jobs ADD COLUMN execution_lease_expires_at_ms INTEGER");
    }
    if (!replayColumns.some(column => column.name === "failure_count")) {
      this.#db.exec("ALTER TABLE replay_jobs ADD COLUMN failure_count INTEGER NOT NULL DEFAULT 0");
    }
    if (!replayColumns.some(column => column.name === "checkpoint_ref_json")) {
      this.#db.exec("ALTER TABLE replay_jobs ADD COLUMN checkpoint_ref_json TEXT");
    }
    if (!replayColumns.some(column => column.name === "checkpoint_revision")) {
      this.#db.exec("ALTER TABLE replay_jobs ADD COLUMN checkpoint_revision INTEGER NOT NULL DEFAULT 0");
    }
    if (!replayColumns.some(column => column.name === "ready_order")) {
      this.#db.exec("ALTER TABLE replay_jobs ADD COLUMN ready_order INTEGER NOT NULL DEFAULT 0");
      this.#db.exec("UPDATE replay_jobs SET ready_order = rowid WHERE ready_order = 0");
    }
    const outboxColumns = this.#db.prepare("PRAGMA table_info(outbox)").all() as Array<{ name: string }>;
    if (!outboxColumns.some(column => column.name === "attempts")) this.#db.exec("ALTER TABLE outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
    if (!outboxColumns.some(column => column.name === "next_attempt_at_ms")) this.#db.exec("ALTER TABLE outbox ADD COLUMN next_attempt_at_ms INTEGER NOT NULL DEFAULT 0");
    if (!outboxColumns.some(column => column.name === "last_error")) this.#db.exec("ALTER TABLE outbox ADD COLUMN last_error TEXT");
    this.#db.exec(`CREATE TABLE IF NOT EXISTS replay_schedule (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), next_order INTEGER NOT NULL
    )`);
    this.#db.prepare("INSERT OR IGNORE INTO replay_schedule (singleton, next_order) VALUES (1, 1)").run();
    const maxReadyOrder = this.#db.prepare("SELECT COALESCE(MAX(ready_order), 0) AS value FROM replay_jobs").get() as { value: number };
    this.#db.prepare("UPDATE replay_schedule SET next_order = MAX(next_order, ?) WHERE singleton = 1").run(maxReadyOrder.value + 1);
    this.#db.exec("CREATE INDEX IF NOT EXISTS replay_jobs_fair_ready ON replay_jobs(state, next_attempt_at_ms, ready_order, replay_id)");
    this.#db.exec("CREATE INDEX IF NOT EXISTS outbox_ingestion_due ON outbox(kind, dispatched_at_ms, next_attempt_at_ms, created_at_ms)");
    const lifecycleColumns = this.#db.prepare("PRAGMA table_info(run_lifecycle)").all() as Array<{ name: string }>;
    let outstandingCountersAdded = false;
    if (!lifecycleColumns.some(column => column.name === "outstanding_units")) {
      this.#db.exec("ALTER TABLE run_lifecycle ADD COLUMN outstanding_units INTEGER NOT NULL DEFAULT 0");
      outstandingCountersAdded = true;
    }
    if (!lifecycleColumns.some(column => column.name === "outstanding_candidates")) {
      this.#db.exec("ALTER TABLE run_lifecycle ADD COLUMN outstanding_candidates TEXT NOT NULL DEFAULT '0'");
      outstandingCountersAdded = true;
    }
    if (!lifecycleColumns.some(column => column.name === "submitted_candidates")) {
      this.#db.exec("ALTER TABLE run_lifecycle ADD COLUMN submitted_candidates TEXT NOT NULL DEFAULT '0'");
      const submittedRows = this.#db.prepare(`SELECT run_id, start_id, end_id FROM jobs WHERE state = 'submitted' ORDER BY run_id`).all() as
        Array<{ run_id: string; start_id: string; end_id: string }>;
      const totals = new Map<string, bigint>();
      for (const row of submittedRows) totals.set(row.run_id, (totals.get(row.run_id) ?? 0n) + BigInt(row.end_id) - BigInt(row.start_id));
      const setSubmitted = this.#db.prepare("UPDATE run_lifecycle SET submitted_candidates = ? WHERE run_id = ?");
      for (const [runId, count] of totals) setSubmitted.run(count.toString(), runId);
    }
    if (outstandingCountersAdded) {
      const activeLeases = this.#db.prepare(`SELECT j.run_id, j.start_id, j.end_id FROM jobs j
        LEFT JOIN returned_jobs r ON r.job_id = j.job_id
        WHERE j.state = 'leased' AND r.job_id IS NULL ORDER BY j.run_id, j.rowid`).all() as
        Array<{ run_id: string; start_id: string; end_id: string }>;
      const counters = new Map<string, { units: number; candidates: bigint }>();
      for (const lease of activeLeases) {
        const current = counters.get(lease.run_id) ?? { units: 0, candidates: 0n };
        current.units++;
        current.candidates += BigInt(lease.end_id) - BigInt(lease.start_id);
        counters.set(lease.run_id, current);
      }
      const updateCounters = this.#db.prepare(`UPDATE run_lifecycle SET outstanding_units = ?, outstanding_candidates = ?
        WHERE run_id = ?`);
      for (const [runId, counts] of counters) updateCounters.run(counts.units, counts.candidates.toString(), runId);
    }
    if (!lifecycleColumns.some(column => column.name === "expires_at_ms")) {
      this.#db.exec("ALTER TABLE run_lifecycle ADD COLUMN expires_at_ms INTEGER");
      this.#db.exec(`UPDATE run_lifecycle SET expires_at_ms = CASE
        WHEN stop_condition = 'deadline' THEN deadline_at_ms
        WHEN stop_condition = 'duration' THEN (SELECT created_at_ms + duration_ms FROM runs WHERE runs.run_id = run_lifecycle.run_id)
        ELSE NULL END`);
    }
    this.#db.exec("CREATE INDEX IF NOT EXISTS run_lifecycle_by_expiry ON run_lifecycle(state, expires_at_ms, run_id)");
    this.#db.exec(`CREATE TABLE IF NOT EXISTS lease_renewals (
      run_id TEXT NOT NULL REFERENCES runs(run_id), request_id TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(job_id),
      generation TEXT NOT NULL, lease_token TEXT NOT NULL, lease_expires_at_ms INTEGER NOT NULL, created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (run_id, request_id)
    )`);
    const renewalColumns = this.#db.prepare("PRAGMA table_info(lease_renewals)").all() as Array<{ name: string }>;
    if (!renewalColumns.some(column => column.name === "lease_expires_at_ms")) {
      this.#db.exec("ALTER TABLE lease_renewals ADD COLUMN lease_expires_at_ms INTEGER NOT NULL DEFAULT 0");
    }
    if (!renewalColumns.some(column => column.name === "request_signature")) this.#db.exec("ALTER TABLE lease_renewals ADD COLUMN request_signature TEXT");
    if (!renewalColumns.some(column => column.name === "lease_duration_ms")) this.#db.exec("ALTER TABLE lease_renewals ADD COLUMN lease_duration_ms INTEGER");
    const startupNow = this.#clock();
    this.#db.prepare(`UPDATE replay_jobs SET execution_lease_expires_at_ms = ?
      WHERE state = 'running' AND execution_lease_expires_at_ms IS NULL`).run(startupNow);
    this.#db.prepare(`INSERT OR IGNORE INTO run_lifecycle
      (run_id, state, stop_condition, duration_ms, deadline_at_ms, expires_at_ms)
      SELECT run_id, state, 'manual', NULL, NULL, NULL FROM runs`).run();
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

  listCampaigns(): Campaign[] {
    const rows = this.#db.prepare("SELECT campaign_id, length, semantics_revision, build_id FROM campaigns ORDER BY campaign_id")
      .all() as Array<Pick<CampaignRow, "campaign_id" | "length" | "semantics_revision" | "build_id">>;
    return rows.map(row => ({ campaignId: row.campaign_id, length: row.length,
      evaluator: { semanticsRevision: row.semantics_revision, buildId: row.build_id } }));
  }

  /** Read campaign-scoped operational counters from durable local SQLite state. */
  campaignOperationalSummary(campaignIdValue: string): {
    observedAt: string;
    activeLeases: number;
    expiredLeases: number;
    pendingIngestion: number;
    pendingValidation: { queued: number; running: number; total: number; oldestCreatedAt: string | null };
  } {
    const campaignId = requireText(campaignIdValue, "campaignId");
    const now = this.#clock();
    const campaign = this.#db.prepare("SELECT length, semantics_revision FROM campaigns WHERE campaign_id = ?").get(campaignId) as
      { length: number; semantics_revision: string } | undefined;
    if (!campaign) throw new RangeError("campaign does not exist");

    const leases = this.#db.prepare(`SELECT
        SUM(CASE WHEN j.lease_expires_at_ms > ? THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN j.lease_expires_at_ms <= ? THEN 1 ELSE 0 END) AS expired
      FROM jobs j LEFT JOIN returned_jobs r ON r.job_id = j.job_id
      WHERE j.campaign_id = ? AND j.state = 'leased' AND r.job_id IS NULL`)
      .get(now, now, campaignId) as { active: number | null; expired: number | null };
    const ingestion = this.#db.prepare(`SELECT COUNT(*) AS count FROM outbox o
      JOIN submission_receipts receipt ON json_extract(o.payload_json, '$.submissionId') = receipt.submission_id
      JOIN jobs j ON j.job_id = receipt.job_id
      WHERE j.campaign_id = ? AND o.kind = 'ingest-submission' AND o.dispatched_at_ms IS NULL`)
      .get(campaignId) as { count: number };
    const validation = this.#db.prepare(`SELECT
        COUNT(DISTINCT CASE WHEN replay.state = 'queued' THEN replay.replay_id END) AS queued,
        COUNT(DISTINCT CASE WHEN replay.state = 'running' THEN replay.replay_id END) AS running,
        MIN(CASE WHEN replay.state IN ('queued', 'running') THEN replay.created_at_ms END) AS oldest_created_at_ms
      FROM submission_replay_claims claim
      JOIN submission_receipts receipt ON receipt.submission_id = claim.submission_id
      JOIN jobs j ON j.job_id = receipt.job_id
      JOIN replay_jobs replay ON replay.replay_id = claim.replay_id
      WHERE j.campaign_id = ? AND replay.length = ? AND replay.semantics_revision = ?`)
      .get(campaignId, campaign.length, campaign.semantics_revision) as { queued: number; running: number; oldest_created_at_ms: number | null };
    const queued = validation.queued ?? 0;
    const running = validation.running ?? 0;
    return {
      observedAt: isoTime(now),
      activeLeases: leases.active ?? 0,
      expiredLeases: leases.expired ?? 0,
      pendingIngestion: ingestion.count,
      pendingValidation: { queued, running, total: queued + running,
        oldestCreatedAt: validation.oldest_created_at_ms === null ? null : isoTime(validation.oldest_created_at_ms) },
    };
  }

  campaignDispatchState(campaignId: string): { paused: boolean; reason: string | null; changedAt: string | null; changedBy: string | null } | undefined {
    const row = this.#db.prepare(`SELECT dispatch_paused, dispatch_reason, dispatch_changed_at_ms, dispatch_changed_by
      FROM campaigns WHERE campaign_id = ?`).get(campaignId) as
      { dispatch_paused: number; dispatch_reason: string | null; dispatch_changed_at_ms: number | null; dispatch_changed_by: string | null } | undefined;
    return row ? { paused: row.dispatch_paused === 1, reason: row.dispatch_reason,
      changedAt: row.dispatch_changed_at_ms === null ? null : isoTime(row.dispatch_changed_at_ms), changedBy: row.dispatch_changed_by } : undefined;
  }

  setCampaignDispatch(input: { campaignId: string; paused: boolean; reason: string; actorAccountId: string }): { campaignId: string; paused: boolean; reason: string | null; changedAt: string; changedBy: string } {
    const campaignId = requireText(input.campaignId, "campaignId");
    const actorAccountId = requireText(input.actorAccountId, "actorAccountId");
    const reason = requireText(input.reason, "reason").trim();
    if (reason.length < 3 || reason.length > 500) throw new TypeError("reason must contain between 3 and 500 characters");
    const now = this.#clock();
    const changedAt = isoTime(now);
    return this.#db.transaction(() => {
      const campaign = this.#db.prepare("SELECT campaign_id, dispatch_paused, dispatch_reason, dispatch_changed_at_ms, dispatch_changed_by FROM campaigns WHERE campaign_id = ?").get(campaignId) as
        { campaign_id: string; dispatch_paused: number; dispatch_reason: string | null; dispatch_changed_at_ms: number | null; dispatch_changed_by: string | null } | undefined;
      if (!campaign) throw new RangeError("campaign does not exist");
      const desired = input.paused ? 1 : 0;
      if (campaign.dispatch_paused !== desired) {
        this.#db.prepare(`UPDATE campaigns SET dispatch_paused = ?, dispatch_reason = ?, dispatch_changed_at_ms = ?, dispatch_changed_by = ?
          WHERE campaign_id = ? AND dispatch_paused = ?`).run(desired, reason, now, actorAccountId, campaignId, campaign.dispatch_paused);
        this.#db.prepare(`INSERT INTO campaign_admin_events (event_id, campaign_id, actor_account_id, action, reason, occurred_at_ms)
          VALUES (?, ?, ?, ?, ?, ?)`).run(this.#idFactory(), campaignId, actorAccountId, input.paused ? "paused" : "resumed", reason, now);
      }
      const current = this.#db.prepare("SELECT dispatch_reason, dispatch_changed_at_ms, dispatch_changed_by FROM campaigns WHERE campaign_id = ?").get(campaignId) as
        { dispatch_reason: string | null; dispatch_changed_at_ms: number | null; dispatch_changed_by: string | null };
      return { campaignId, paused: input.paused, reason: input.paused ? current.dispatch_reason : null,
        changedAt: isoTime(current.dispatch_changed_at_ms ?? now), changedBy: current.dispatch_changed_by ?? actorAccountId };
    }).immediate();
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
  createRun(input: CreateRunInput): Run {
    const runId = requireText(input.runId, "runId");
    const campaignId = requireText(input.campaignId, "campaignId");
    const campaign = this.#db.prepare("SELECT * FROM campaigns WHERE campaign_id = ?").get(campaignId) as CampaignRow | undefined;
    if (!campaign) throw new RangeError("campaign does not exist");
    const createdAtMs = this.#clock();
    const normalized = normalizeRunCreateInput(input, campaign.length, createdAtMs);
    const guestId = normalized.guestId;
    const allowance = BigInt(normalized.candidateAllowance);
    const stopCondition = normalized.stopCondition;
    const durationMs = stopCondition.kind === "duration" ? stopCondition.durationMs : null;
    const deadlineAtMs = stopCondition.kind === "deadline" ? Date.parse(stopCondition.deadlineAt) : null;
    this.#db.transaction(() => {
      this.#db.prepare(`INSERT INTO runs
        (run_id, guest_id, campaign_id, candidate_allowance, allocated_candidates, state, created_at_ms)
        VALUES (?, ?, ?, ?, '0', 'created', ?)`)
        .run(runId, guestId, campaignId, allowance.toString(), createdAtMs);
      const expiresAtMs = normalized.expiresAtMs ?? null;
      this.#db.prepare(`INSERT INTO run_lifecycle
        (run_id, state, stop_condition, duration_ms, deadline_at_ms, expires_at_ms) VALUES (?, 'created', ?, ?, ?, ?)`)
        .run(runId, stopCondition.kind, durationMs, deadlineAtMs, expiresAtMs);
    }).immediate();
    return this.getRun(runId)!;
  }

  getRun(runId: string): Run | undefined {
    const now = this.#clock();
    return this.#db.transaction((): Run | undefined => {
      this.#refreshRunLifecycle(runId, now);
      const lifecycleState = this.#db.prepare("SELECT state FROM run_lifecycle WHERE run_id = ?")
        .get(runId) as { state: Run["state"] } | undefined;
      if (lifecycleState && ["stopped", "expired", "completed"].includes(lifecycleState.state)) {
        this.#returnOutstanding(runId, now, lifecycleState.state === "stopped" ? "stopped" : "run-expired");
      } else this.#returnExpiredLeases(now, 32, runId);
      this.#refreshCompletion(runId);
      const row = this.#db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as RunRow | undefined;
      if (!row) return undefined;
      const lifecycle = this.#db.prepare("SELECT * FROM run_lifecycle WHERE run_id = ?")
        .get(runId) as RunLifecycleRow | undefined;
      if (!lifecycle) throw new Error("run lifecycle record is missing");
      const expiresAtMs = lifecycle.stop_condition === "duration"
        ? row.created_at_ms + lifecycle.duration_ms!
        : lifecycle.stop_condition === "deadline" ? lifecycle.deadline_at_ms : null;
      const stopCondition: RunStopCondition = lifecycle.stop_condition === "duration"
        ? { kind: "duration", durationMs: lifecycle.duration_ms! }
        : lifecycle.stop_condition === "deadline"
          ? { kind: "deadline", deadlineAt: isoTime(lifecycle.deadline_at_ms!) }
          : { kind: lifecycle.stop_condition };
      return {
        runId: row.run_id,
        guestId: row.guest_id,
        campaignId: row.campaign_id,
        candidateAllowance: row.candidate_allowance,
        allocatedCandidates: row.allocated_candidates,
        state: lifecycle.state,
        createdAt: isoTime(row.created_at_ms),
        stopCondition,
        expiresAt: expiresAtMs === null ? null : isoTime(expiresAtMs),
      };
    }).immediate();
  }

  runStatus(runId: string, options: RunStatusOptions = {}): RunStatus {
    const limit = statusPageLimit(options.limit);
    const afterJobId = options.cursor === undefined ? undefined : decodeRunStatusCursor(runId, options.cursor);
    const run = this.getRun(runId);
    if (!run) throw new RangeError("run does not exist");
    const counters = this.#db.prepare(`SELECT outstanding_units, outstanding_candidates, submitted_candidates FROM run_lifecycle WHERE run_id = ?`)
      .get(runId) as { outstanding_units: number; outstanding_candidates: string; submitted_candidates: string };
    const rows = this.#db.prepare(`SELECT j.job_id, j.start_id, j.end_id, j.generation, j.lease_expires_at_ms
      FROM jobs j LEFT JOIN returned_jobs r ON r.job_id = j.job_id
      WHERE j.run_id = ? AND j.state = 'leased' AND r.job_id IS NULL AND (? IS NULL OR j.job_id > ?)
      ORDER BY j.job_id LIMIT ?`).all(runId, afterJobId ?? null, afterJobId ?? null, limit + 1) as
      Array<{ job_id: string; start_id: string; end_id: string; generation: string; lease_expires_at_ms: number }>;
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      outstandingLeases: page.map(row => ({ jobId: row.job_id, interval: { startId: row.start_id, endId: row.end_id },
        generation: row.generation, expiresAt: isoTime(row.lease_expires_at_ms) })),
      nextCursor: hasMore ? encodeRunStatusCursor(runId, page.at(-1)!.job_id) : null,
      outstandingCandidates: counters.outstanding_candidates,
      outstandingUnits: counters.outstanding_units,
      submittedCandidates: counters.submitted_candidates,
    };
  }

  pauseRun(runIdValue: string): Run {
    const runId = requireText(runIdValue, "runId");
    const now = this.#clock();
    this.#db.transaction(() => {
      this.#refreshRunLifecycle(runId, now);
      const row = this.#db.prepare("SELECT state FROM run_lifecycle WHERE run_id = ?").get(runId) as { state: Run["state"] } | undefined;
      if (!row) throw new RangeError("run does not exist");
      if (row.state === "created" || row.state === "active") {
        this.#db.prepare("UPDATE run_lifecycle SET state = 'paused' WHERE run_id = ?").run(runId);
      } else if (row.state !== "paused") throw new RangeError(`cannot pause a ${row.state} run`);
    }).immediate();
    return this.getRun(runId)!;
  }

  resumeRun(runIdValue: string): Run {
    const runId = requireText(runIdValue, "runId");
    const now = this.#clock();
    this.#db.transaction(() => {
      this.#refreshRunLifecycle(runId, now);
      const row = this.#db.prepare("SELECT state FROM run_lifecycle WHERE run_id = ?").get(runId) as { state: Run["state"] } | undefined;
      if (!row) throw new RangeError("run does not exist");
      if (row.state !== "paused") throw new RangeError(`cannot resume a ${row.state} run`);
      this.#db.prepare("UPDATE run_lifecycle SET state = 'active' WHERE run_id = ?").run(runId);
      this.#db.prepare("UPDATE runs SET state = 'active' WHERE run_id = ?").run(runId);
      this.#returnExpiredLeases(now, 32, runId);
    }).immediate();
    return this.getRun(runId)!;
  }

  stopRun(runIdValue: string): Run {
    const runId = requireText(runIdValue, "runId");
    const now = this.#clock();
    this.#db.transaction(() => {
      this.#refreshRunLifecycle(runId, now);
      const row = this.#db.prepare("SELECT state FROM run_lifecycle WHERE run_id = ?").get(runId) as { state: Run["state"] } | undefined;
      if (!row) throw new RangeError("run does not exist");
      if (row.state !== "stopped" && row.state !== "expired" && row.state !== "completed") {
        this.#db.prepare("UPDATE run_lifecycle SET state = 'stopped' WHERE run_id = ?").run(runId);
        this.#returnOutstanding(runId, now, "stopped");
      }
    }).immediate();
    return this.getRun(runId)!;
  }

  sweepExpiredRuns(limit = 32): number {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 1024) throw new RangeError("maintenance page size must be from 1 to 1024");
    const now = this.#clock();
    return this.#db.transaction(() => {
      const dueRuns = this.#db.prepare(`SELECT run_id FROM run_lifecycle
        WHERE state IN ('created', 'active', 'paused') AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?
        ORDER BY expires_at_ms, run_id LIMIT ?`).all(now, limit) as Array<{ run_id: string }>;
      for (const row of dueRuns) this.#refreshRunLifecycle(row.run_id, now);
      const expiredLeases = this.#returnExpiredLeases(now, limit);
      const stoppedLeases = this.#returnTerminalOutstanding(now, limit);
      return dueRuns.length + expiredLeases + stoppedLeases;
    }).immediate();
  }

  lease(input: LeaseRequest): AssignedInterval | null {
    const outcome = this.leaseOutcome(input);
    return outcome.status === "leased" ? outcome.assignment : null;
  }

  leaseOutcome(input: LeaseRequest): LeaseOutcome {
    const requestedRanges = input.requestedRanges ?? 1;
    if (!Number.isSafeInteger(requestedRanges) || requestedRanges < 1 || requestedRanges > 10)
      throw new RangeError("requestedRanges must be an integer between 1 and 10");
    const assignments: AssignedInterval[] = [];
    let terminal: LeaseOutcome = { status: "waiting" };
    for (let index = 0; index < requestedRanges; index++) {
      const outcome = this.#leaseOneOutcome({ ...input, requestId: `${input.requestId}:${index}`, requestedRanges: 1 });
      if (outcome.status !== "leased") { terminal = outcome; break; }
      assignments.push(outcome.assignment);
    }
    if (assignments.length > 0) return { status: "leased", assignment: assignments[0], assignments };
    return terminal;
  }

  #leaseOneOutcome(input: LeaseRequest): LeaseOutcome {
    const runId = requireText(input.runId, "runId");
    const requestId = requireText(input.requestId, "requestId");
    const requested = parseDecimalUint(input.requestedCandidates, "requestedCandidates", UINT64_EXCLUSIVE_END);
    if (requested === 0n) throw new RangeError("requestedCandidates must be positive");
    if (!Number.isSafeInteger(input.leaseDurationMs) || input.leaseDurationMs <= 0) {
      throw new RangeError("leaseDurationMs must be a positive safe integer");
    }
    if (input.maxOutstandingUnits !== undefined &&
        (!Number.isSafeInteger(input.maxOutstandingUnits) || input.maxOutstandingUnits <= 0)) {
      throw new RangeError("maxOutstandingUnits must be a positive safe integer");
    }
    const maxOutstandingCandidates = input.maxOutstandingCandidates === undefined ? undefined :
      parseDecimalUint(input.maxOutstandingCandidates, "maxOutstandingCandidates", UINT64_EXCLUSIVE_END);
    if (maxOutstandingCandidates === 0n) throw new RangeError("maxOutstandingCandidates must be positive");
    const now = this.#clock();
    isoTime(now);
    const expiresAtMs = now + input.leaseDurationMs;
    isoTime(expiresAtMs);

    return this.#db.transaction((): LeaseOutcome => {
      const run = this.#db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as RunRow | undefined;
      if (!run) throw new RangeError("run does not exist");
      this.#refreshRunLifecycle(runId, now);
      const lifecycle = this.#db.prepare("SELECT * FROM run_lifecycle WHERE run_id = ?")
        .get(runId) as RunLifecycleRow;
      if (lifecycle.state === "paused" || lifecycle.state === "stopped" ||
          lifecycle.state === "expired" || lifecycle.state === "completed") {
        return { status: lifecycle.state === "completed" ? "exhausted" : lifecycle.state };
      }
      this.#returnExpiredLeases(now, 32, runId);
      const reservationOwnerId = input.reservationOwnerId === undefined ? run.guest_id : requireText(input.reservationOwnerId, "reservationOwnerId");
      const priorRequest = this.#db.prepare(`SELECT j.*, r.generation AS request_generation,
        r.lease_token AS request_lease_token, r.lease_expires_at_ms AS request_expires_at_ms FROM lease_requests r
        JOIN jobs j ON j.job_id = r.job_id WHERE r.run_id = ? AND r.request_id = ?`).get(runId, requestId) as JobRow | undefined;
      if (priorRequest) {
        const request = priorRequest as LeaseRequestRow;
        if (request.reservation_owner_id !== null && request.reservation_owner_id !== reservationOwnerId)
          throw new RangeError("lease request belongs to a different reservation owner");
        if (request.state !== "leased" || Number(request.request_expires_at_ms) <= now || request.generation !== request.request_generation ||
            this.#db.prepare("SELECT 1 FROM returned_jobs WHERE job_id = ?").get(request.job_id)) {
          return { status: "waiting" };
        }
        if (request.reservation_owner_id === null) {
          this.#db.prepare("UPDATE jobs SET reservation_owner_id = ? WHERE job_id = ? AND reservation_owner_id IS NULL")
            .run(reservationOwnerId, request.job_id);
        }
      const assignment = this.#assignment({
          ...request,
          generation: request.request_generation,
          lease_token: request.request_lease_token,
          lease_expires_at_ms: request.request_expires_at_ms,
        });
        return { status: "leased", assignment, assignments: [assignment] };
      }

      const campaign = this.#db.prepare("SELECT * FROM campaigns WHERE campaign_id = ?").get(run.campaign_id) as CampaignRow;
      if (campaign.dispatch_paused) return { status: "paused" };
      const fixedRangeSize = CANDIDATE_RANGE_SIZE;
      if (campaign.length !== 16 || requested !== fixedRangeSize)
        throw new RangeError("clients must request exactly one full length-16 candidate range");
      const allocated = BigInt(run.allocated_candidates);
      const allowance = BigInt(run.candidate_allowance);
      const remainingAllowance = allowance - allocated;
      if (remainingAllowance <= 0n) {
        const outstanding = this.#outstandingCount(runId);
        if (outstanding === 0) this.#refreshCompletion(runId);
        return { status: outstanding > 0 ? "waiting" : "exhausted" };
      }

      const ready = this.#db.prepare(`SELECT * FROM ready_intervals WHERE campaign_id = ?
        ORDER BY created_at_ms, ready_id LIMIT 1`).get(run.campaign_id) as {
          ready_id: string; start_id: string; end_id: string; generation: string;
        } | undefined;
      const campaignEnd = candidateSpaceSize(campaign.length);
      let campaignCursor = BigInt(campaign.next_id);
      let intervalStart = ready ? BigInt(ready.start_id) : campaignCursor;

      // Walk past ranges covered by a checked generalisation before dispatching
      // the next range. Unsupported shapes fall through to ordinary work.
      while (!ready && intervalStart < campaignEnd) {
        const certificate = generalizeCertifiedSuffixRange(campaign.length, intervalStart);
        if (!certificate) break;
        this.#db.prepare(`INSERT INTO certified_suffix_ranges
          (campaign_id, start_id, end_id, representative_id, candidate_count, proof_id, outcome, score, recorded_at_ms)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(campaign.campaign_id, certificate.rangeStart.toString(), certificate.rangeEnd.toString(),
            certificate.representativeId.toString(), certificate.candidateCount.toString(), certificate.proofId,
            certificate.outcome, certificate.score, now);
        this.#db.prepare("UPDATE campaigns SET next_id = ? WHERE campaign_id = ? AND next_id = ?")
          .run(certificate.rangeEnd.toString(), campaign.campaign_id, campaignCursor.toString());
        campaignCursor = certificate.rangeEnd;
        intervalStart = campaignCursor;
      }

      const intervalEnd = ready ? BigInt(ready.end_id) : campaignEnd;
      const available = intervalEnd - intervalStart;
      if (available < 0n) throw new Error("ready interval inventory contains an empty or reversed range");
      if (available === 0n) {
        const outstanding = this.#db.prepare(`SELECT COUNT(*) AS count FROM jobs j
          LEFT JOIN returned_jobs r ON r.job_id = j.job_id
          WHERE j.campaign_id = ? AND j.state = 'leased' AND r.job_id IS NULL`).get(run.campaign_id) as { count: number };
        if (outstanding.count > 0) return { status: "waiting" };
        this.#db.prepare("UPDATE run_lifecycle SET state = 'completed' WHERE run_id = ?").run(runId);
        return { status: "exhausted" };
      }
      const reservation = this.#db.prepare(`SELECT outstanding_units, outstanding_candidates FROM run_lifecycle WHERE run_id = ?`)
        .get(runId) as { outstanding_units: number; outstanding_candidates: string };
      const accountReservations = this.#db.prepare(`SELECT
        (SELECT COUNT(*) FROM jobs j LEFT JOIN returned_jobs r ON r.job_id = j.job_id
          WHERE j.reservation_owner_id = ? AND j.state = 'leased' AND r.job_id IS NULL AND j.lease_expires_at_ms > ?) AS unsubmitted,
        (SELECT COUNT(*) FROM jobs j
          WHERE j.reservation_owner_id = ? AND j.state = 'submitted'
            AND (NOT EXISTS (SELECT 1 FROM reported_intervals ri WHERE ri.job_id = j.job_id)
              OR EXISTS (SELECT 1 FROM reported_intervals ri
                JOIN submission_replay_claims src ON src.submission_id = ri.submission_id
                JOIN replay_jobs rj ON rj.replay_id = src.replay_id
                WHERE ri.job_id = j.job_id AND rj.state IN ('queued', 'running')))) AS unverified`)
        .get(reservationOwnerId, now, reservationOwnerId) as { unsubmitted: number; unverified: number };
      if (accountReservations.unsubmitted >= 10 || accountReservations.unverified >= 20)
        return { status: "waiting", reason: "reservation-limit" };
      if (input.maxOutstandingUnits !== undefined && reservation.outstanding_units >= input.maxOutstandingUnits) {
        return { status: "waiting", reason: "reservation-limit" };
      }
      let reservationCapacity = UINT64_EXCLUSIVE_END;
      if (maxOutstandingCandidates !== undefined) {
        reservationCapacity = maxOutstandingCandidates - BigInt(reservation.outstanding_candidates);
        if (reservationCapacity <= 0n) return { status: "waiting", reason: "reservation-limit" };
      }
      const rangeRemaining = candidatePrefixRangeEnd(campaign.length, intervalStart) - intervalStart;
      if (fixedRangeSize !== undefined && (intervalStart % fixedRangeSize !== 0n || rangeRemaining < fixedRangeSize)) {
        throw new Error("length-16 campaign cursor is not aligned to a complete nine-nibble candidate range");
      }
      if (fixedRangeSize !== undefined && (remainingAllowance < fixedRangeSize || available < fixedRangeSize || reservationCapacity < fixedRangeSize))
        return { status: "waiting", reason: "reservation-limit" };
      const amount = fixedRangeSize ?? [requested, remainingAllowance, available, reservationCapacity, rangeRemaining].reduce((a, b) => a < b ? a : b);
      const end = intervalStart + amount;
      const job: JobRow = {
        job_id: this.#idFactory(),
        campaign_id: campaign.campaign_id,
        run_id: run.run_id,
        length: campaign.length,
        start_id: intervalStart.toString(),
        end_id: end.toString(),
        generation: ready ? (BigInt(ready.generation) + 1n).toString() : "1",
        lease_token: this.#idFactory(),
        lease_expires_at_ms: expiresAtMs,
        state: "leased",
        semantics_revision: campaign.semantics_revision,
        build_id: campaign.build_id,
        reservation_owner_id: reservationOwnerId,
      };
      this.#db.prepare(`INSERT INTO jobs
        (job_id, campaign_id, run_id, length, start_id, end_id, generation, lease_token,
         lease_expires_at_ms, state, semantics_revision, build_id, reservation_owner_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'leased', ?, ?, ?)`)
        .run(job.job_id, job.campaign_id, job.run_id, job.length, job.start_id, job.end_id, job.generation,
          job.lease_token, job.lease_expires_at_ms, job.semantics_revision, job.build_id, job.reservation_owner_id);
      if (ready) {
        if (end === BigInt(ready.end_id)) {
          this.#db.prepare("DELETE FROM ready_intervals WHERE ready_id = ?").run(ready.ready_id);
        } else {
          this.#db.prepare("UPDATE ready_intervals SET start_id = ? WHERE ready_id = ?")
            .run(end.toString(), ready.ready_id);
        }
      } else {
        this.#db.prepare("UPDATE campaigns SET next_id = ? WHERE campaign_id = ? AND next_id = ?")
          .run(end.toString(), campaign.campaign_id, campaignCursor.toString());
      }
      this.#db.prepare("UPDATE runs SET allocated_candidates = ?, state = 'active' WHERE run_id = ?")
        .run((allocated + amount).toString(), run.run_id);
      this.#db.prepare("UPDATE run_lifecycle SET state = 'active' WHERE run_id = ? AND state = 'created'").run(runId);
      this.#db.prepare(`INSERT INTO lease_requests
        (run_id, request_id, job_id, generation, lease_token, lease_expires_at_ms) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(runId, requestId, job.job_id, job.generation, job.lease_token, job.lease_expires_at_ms);
      this.#adjustOutstanding(runId, 1, amount);
      const assignment = this.#assignment(job);
      return { status: "leased", assignment, assignments: [assignment] };
    }).immediate();
  }

  renewLease(input: LeaseRenewalRequest): LeaseRenewalOutcome {
    const runId = requireText(input.runId, "runId");
    const requestId = requireText(input.requestId, "requestId");
    const assignment = parseAssignedInterval(input.assignment);
    if (assignment.runId !== runId) throw new RangeError("renewal assignment belongs to a different run");
    if (!Number.isSafeInteger(input.leaseDurationMs) || input.leaseDurationMs <= 0) {
      throw new RangeError("leaseDurationMs must be a positive safe integer");
    }
    const now = this.#clock();
    isoTime(now);
    const proposedExpiry = now + input.leaseDurationMs;
    isoTime(proposedExpiry);
    const requestSignature = JSON.stringify([runId, requestId, assignment, input.leaseDurationMs]);

    return this.#db.transaction((): LeaseRenewalOutcome => {
      if (!this.#db.prepare("SELECT 1 FROM runs WHERE run_id = ?").get(runId)) throw new RangeError("run does not exist");
      const prior = this.#db.prepare(`SELECT job_id, generation, lease_token, lease_expires_at_ms, request_signature, lease_duration_ms
        FROM lease_renewals WHERE run_id = ? AND request_id = ?`).get(runId, requestId) as
        { job_id: string; generation: string; lease_token: string; lease_expires_at_ms: number; request_signature: string | null; lease_duration_ms: number | null } | undefined;
      if (prior) {
        if (prior.request_signature === null || prior.request_signature !== requestSignature || prior.lease_duration_ms !== input.leaseDurationMs ||
            prior.job_id !== assignment.jobId || prior.generation !== assignment.lease.generation || prior.lease_token !== assignment.lease.token)
          throw new RangeError("renewal requestId was already used for different or legacy request content");
        return { status: "renewed", assignment: parseAssignedInterval({ ...assignment,
          lease: { ...assignment.lease, expiresAt: isoTime(prior.lease_expires_at_ms) } }) };
      }
      this.#refreshRunLifecycle(runId, now);
      const lifecycle = this.#db.prepare("SELECT * FROM run_lifecycle WHERE run_id = ?")
        .get(runId) as RunLifecycleRow | undefined;
      if (!lifecycle) throw new RangeError("run does not exist");
      if (lifecycle.state === "paused" || lifecycle.state === "stopped" ||
          lifecycle.state === "expired" || lifecycle.state === "completed") {
        return { status: lifecycle.state === "completed" ? "expired" : lifecycle.state };
      }
      const job = this.#db.prepare(`SELECT j.*, c.semantics_revision AS semantics_revision,
        c.build_id AS build_id FROM jobs j JOIN campaigns c ON c.campaign_id = j.campaign_id
        WHERE j.job_id = ?`).get(assignment.jobId) as JobRow | undefined;
      if (!job || job.run_id !== runId || job.campaign_id !== assignment.campaignId ||
          job.length !== assignment.length || job.start_id !== assignment.interval.startId ||
          job.end_id !== assignment.interval.endId || job.generation !== assignment.lease.generation ||
          job.lease_token !== assignment.lease.token || job.semantics_revision !== assignment.evaluator.semanticsRevision ||
          job.build_id !== assignment.evaluator.buildId || job.state !== "leased" ||
          this.#db.prepare("SELECT 1 FROM returned_jobs WHERE job_id = ?").get(assignment.jobId)) {
        return { status: "stale" };
      }
      if (job.lease_expires_at_ms <= now) return { status: "expired" };

      const runExpiry = lifecycle.expires_at_ms;
      const renewedExpiry = runExpiry === null ? proposedExpiry : Math.min(proposedExpiry, runExpiry);
      if (renewedExpiry <= now) return { status: "expired" };
      const changed = this.#db.prepare(`UPDATE jobs SET lease_expires_at_ms = ?
        WHERE job_id = ? AND state = 'leased' AND generation = ? AND lease_token = ? AND lease_expires_at_ms > ?`)
        .run(renewedExpiry, job.job_id, job.generation, job.lease_token, now).changes;
      if (changed !== 1) return { status: "waiting" };
      this.#db.prepare(`UPDATE lease_requests SET lease_expires_at_ms = ?
        WHERE run_id = ? AND job_id = ? AND generation = ? AND lease_token = ?`)
        .run(renewedExpiry, runId, job.job_id, job.generation, job.lease_token);
      this.#db.prepare(`INSERT INTO lease_renewals
        (run_id, request_id, job_id, generation, lease_token, lease_expires_at_ms, created_at_ms, request_signature, lease_duration_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(runId, requestId, job.job_id, job.generation, job.lease_token, renewedExpiry, now, requestSignature, input.leaseDurationMs);
      return { status: "renewed", assignment: this.#assignment({ ...job, lease_expires_at_ms: renewedExpiry }) };
    }).immediate();
  }

  submit(input: SubmitUnitResultInput): SubmissionReceipt {
    return this.#submitReceipt(input);
  }

  receive(command: ReceiptCommand): SubmissionReceipt {
    const { validation: _validation, ...workerResult } = command.result;
    return this.#submitReceipt({
      submissionId: command.submissionId,
      assignment: command.assignment,
      result: workerResult,
      contentHash: command.contentHash,
      ownerId: command.ownerId,
    });
  }

  #submitReceipt(input: SubmitUnitResultInput & { ownerId?: string }): SubmissionReceipt {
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
        if (input.ownerId) {
          const existingOwner = this.#db.prepare(`SELECT r.guest_id AS owner_id FROM jobs j JOIN runs r ON r.run_id = j.run_id
            WHERE j.job_id = ?`).get(existing.job_id) as { owner_id: string } | undefined;
          if (existingOwner?.owner_id !== input.ownerId) throw new RangeError("receipt belongs to another run owner");
        }
        return this.#receipt(existing);
      }

      this.#refreshRunLifecycle(assignment.runId, now);
      const lifecycle = this.#db.prepare("SELECT state FROM run_lifecycle WHERE run_id = ?")
        .get(assignment.runId) as { state: Run["state"] } | undefined;
      if (!lifecycle || lifecycle.state === "stopped" || lifecycle.state === "expired" || lifecycle.state === "completed") {
        throw new RangeError(`run does not accept new results in ${lifecycle?.state ?? "missing"} state`);
      }
      if (input.ownerId) {
        const owner = this.#db.prepare("SELECT guest_id AS owner_id FROM runs WHERE run_id = ?")
          .get(assignment.runId) as { owner_id: string } | undefined;
        if (owner?.owner_id !== input.ownerId) throw new RangeError("run belongs to another owner");
      }

      const job = this.#db.prepare(`SELECT j.*, c.semantics_revision AS semantics_revision,
        c.build_id AS build_id FROM jobs j JOIN campaigns c ON c.campaign_id = j.campaign_id
        WHERE j.job_id = ?`).get(assignment.jobId) as JobRow | undefined;
      if (!job || job.campaign_id !== assignment.campaignId || job.run_id !== assignment.runId ||
          job.length !== assignment.length || job.start_id !== assignment.interval.startId || job.end_id !== assignment.interval.endId ||
          job.generation !== assignment.lease.generation || job.lease_token !== assignment.lease.token ||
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
      const changed = this.#db.prepare("UPDATE jobs SET state = 'submitted' WHERE job_id = ? AND generation = ? AND state = 'leased'")
        .run(job.job_id, job.generation).changes;
      if (changed !== 1) throw new RangeError("assignment is no longer an outstanding lease");
      this.#adjustOutstanding(job.run_id, -1, -(BigInt(job.end_id) - BigInt(job.start_id)));
      const lifecycleCounters = this.#db.prepare("SELECT submitted_candidates FROM run_lifecycle WHERE run_id = ?")
        .get(job.run_id) as { submitted_candidates: string };
      this.#db.prepare("UPDATE run_lifecycle SET submitted_candidates = ? WHERE run_id = ?")
        .run((BigInt(lifecycleCounters.submitted_candidates) + BigInt(job.end_id) - BigInt(job.start_id)).toString(), job.run_id);
      const outboxId = `ingest:${submissionId}`;
      const payload = JSON.stringify({ submissionId, jobId: job.job_id });
      this.#db.prepare(`INSERT INTO outbox (outbox_id, kind, payload_json, created_at_ms)
        VALUES (?, 'ingest-submission', ?, ?)`)
        .run(outboxId, payload, now);
      this.#refreshCompletion(job.run_id);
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
        const readyOrder = this.#nextReplayOrder();
        this.#db.prepare(`INSERT OR IGNORE INTO replay_jobs
          (replay_id, semantics_revision, length, candidate_id, claimed_score, state, generation,
           attempts, checkpoint, next_attempt_at_ms, ready_order, created_at_ms, updated_at_ms)
          VALUES (?, ?, ?, ?, ?, 'queued', 0, 0, NULL, ?, ?, ?, ?)`)
          .run(this.#idFactory(), job.semantics_revision, job.length, winner.id, winner.score,
            recordedAt, readyOrder, recordedAt, recordedAt);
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

  listRunEvidence(runIdValue: string, options: RunListOptions = {}): RunEvidencePage {
    const runId = requireText(runIdValue, "runId"), limit = runListLimit(options.limit);
    const after = decodeRunListCursor(runId, "evidence", options.cursor);
    const rows = this.#runReceiptRefs(runId, limit + 1, after);
    const hasMore = rows.length > limit, page = rows.slice(0, limit);
    const last = page.at(-1);
    return { items: page.map(row => this.#evidenceSummary(row.submission_id)),
      nextCursor: hasMore && last ? encodeRunListCursor(runId, "evidence", last.received_at_ms, last.submission_id) : null };
  }

  #evidenceSummary(submissionId: string): RunEvidenceSummary {
    const report = this.#db.prepare("SELECT winner_count FROM reported_intervals WHERE submission_id = ?")
      .get(submissionId) as { winner_count: number } | undefined;
    return { submissionId, intervalReported: report !== undefined, assurance: "unselected", winnerCount: report?.winner_count ?? 0 };
  }

  #reportEvidence(submissionId: string): ReportEvidenceStatus {
    const report = this.#db.prepare(`SELECT winner_count FROM reported_intervals WHERE submission_id = ?`).get(submissionId) as { winner_count: number } | undefined;
    const winners = this.#evidenceWinnerPage(submissionId, { limit: 100 });
    return {
      submissionId,
      intervalReported: report !== undefined,
      assurance: "unselected",
      winnerCount: report?.winner_count ?? 0,
      winners: winners.items,
      winnersNextCursor: winners.nextCursor,
    };
  }

  listEvidenceWinners(runId: string, submissionId: string, options: RunListOptions = {}): EvidenceWinnerPage {
    const run = this.#db.prepare(`SELECT 1 FROM submission_receipts r JOIN jobs j ON j.job_id = r.job_id
      JOIN reported_intervals i ON i.submission_id = r.submission_id WHERE j.run_id = ? AND r.submission_id = ?`)
      .get(requireText(runId, "runId"), requireText(submissionId, "submissionId"));
    if (!run) throw new RangeError("submission evidence does not exist for this run");
    return this.#evidenceWinnerPage(submissionId, options);
  }

  #evidenceWinnerPage(submissionId: string, options: RunListOptions): EvidenceWinnerPage {
    const limit = runListLimit(options.limit), after = decodeEvidenceWinnersCursor(submissionId, options.cursor);
    const rows = this.#db.prepare(`SELECT c.candidate_id, c.claimed_score, r.state, r.actual_score
      FROM submission_replay_claims c JOIN replay_jobs r ON r.replay_id = c.replay_id
      WHERE c.submission_id = ? AND (? IS NULL OR length(c.candidate_id) > length(?) OR
        (length(c.candidate_id) = length(?) AND c.candidate_id > ?))
      ORDER BY length(c.candidate_id), c.candidate_id LIMIT ?`)
      .all(submissionId, after ?? null, after ?? null, after ?? null, after ?? null, limit + 1) as
      Array<{ candidate_id: string; claimed_score: string; state: "queued" | "running" | "replayed" | "rejected"; actual_score: string | null }>;
    const hasMore = rows.length > limit, page = rows.slice(0, limit), last = page.at(-1);
    return { items: page.map(winner => ({ candidateId: winner.candidate_id, claimedScore: winner.claimed_score,
      replayState: winner.state, actualScore: winner.actual_score })),
    nextCursor: hasMore && last ? encodeEvidenceWinnersCursor(submissionId, last.candidate_id) : null };
  }

  listRunReceipts(runIdValue: string, options: RunListOptions = {}): RunReceiptPage {
    const runId = requireText(runIdValue, "runId"), limit = runListLimit(options.limit);
    const after = decodeRunListCursor(runId, "receipts", options.cursor);
    const rows = this.#db.prepare(`SELECT r.* FROM submission_receipts r JOIN jobs j ON j.job_id = r.job_id
      WHERE j.run_id = ? AND (? IS NULL OR r.received_at_ms > ? OR (r.received_at_ms = ? AND r.submission_id > ?))
      ORDER BY r.received_at_ms, r.submission_id LIMIT ?`)
      .all(runId, after?.receivedAtMs ?? null, after?.receivedAtMs ?? null, after?.receivedAtMs ?? null,
        after?.submissionId ?? null, limit + 1) as ReceiptRow[];
    const hasMore = rows.length > limit, page = rows.slice(0, limit), last = page.at(-1);
    return { items: page.map(row => this.#receipt(row)),
      nextCursor: hasMore && last ? encodeRunListCursor(runId, "receipts", last.received_at_ms, last.submission_id) : null };
  }

  #runReceiptRefs(runId: string, limit: number, after?: { receivedAtMs: number; submissionId: string }): Array<{ submission_id: string; received_at_ms: number }> {
    return this.#db.prepare(`SELECT r.submission_id, r.received_at_ms FROM submission_receipts r JOIN jobs j ON j.job_id = r.job_id
      WHERE j.run_id = ? AND (? IS NULL OR r.received_at_ms > ? OR (r.received_at_ms = ? AND r.submission_id > ?))
      ORDER BY r.received_at_ms, r.submission_id LIMIT ?`)
      .all(runId, after?.receivedAtMs ?? null, after?.receivedAtMs ?? null, after?.receivedAtMs ?? null,
        after?.submissionId ?? null, limit) as Array<{ submission_id: string; received_at_ms: number }>;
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

  nextPendingIngestion(): { outboxId: string; submissionId: string } | undefined {
    const now = this.#clock();
    const row = this.#db.prepare(`SELECT outbox_id, payload_json FROM outbox
      WHERE kind = 'ingest-submission' AND dispatched_at_ms IS NULL AND next_attempt_at_ms <= ?
      ORDER BY next_attempt_at_ms, created_at_ms, rowid LIMIT 1`).get(now) as
      { outbox_id: string; payload_json: string } | undefined;
    if (!row) return undefined;
    const payload = JSON.parse(row.payload_json) as { submissionId?: unknown };
    if (typeof payload.submissionId !== "string") throw new Error("ingestion outbox payload lacks submissionId");
    return { outboxId: row.outbox_id, submissionId: payload.submissionId };
  }

  retryIngestion(outboxIdValue: string, error: string): boolean {
    const outboxId = requireText(outboxIdValue, "outboxId");
    const now = this.#clock();
    return this.#db.transaction(() => {
      const row = this.#db.prepare(`SELECT attempts FROM outbox WHERE outbox_id = ? AND kind = 'ingest-submission'
        AND dispatched_at_ms IS NULL`).get(outboxId) as { attempts: number } | undefined;
      if (!row) return false;
      const delay = Math.min(60_000, 250 * (2 ** Math.min(row.attempts, 8)));
      return this.#db.prepare(`UPDATE outbox SET attempts = attempts + 1, next_attempt_at_ms = ?, last_error = ?
        WHERE outbox_id = ? AND kind = 'ingest-submission' AND dispatched_at_ms IS NULL`)
        .run(now + delay, error.slice(0, 1024), outboxId).changes === 1;
    }).immediate();
  }

  recoverInterruptedReplays(limit = 32): number {
    const now = this.#clock();
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 1024) throw new RangeError("recovery limit must be from 1 to 1024");
    return this.#db.transaction(() => {
      const rows = this.#db.prepare(`SELECT replay_id FROM replay_jobs WHERE state = 'running'
        AND execution_lease_expires_at_ms <= ? ORDER BY execution_lease_expires_at_ms, replay_id LIMIT ?`).all(now, limit) as Array<{ replay_id: string }>;
      const update = this.#db.prepare(`UPDATE replay_jobs SET state = 'queued', generation = generation + 1,
        execution_lease_token = NULL, execution_lease_expires_at_ms = NULL,
        next_attempt_at_ms = ?, ready_order = ?, updated_at_ms = ? WHERE replay_id = ? AND state = 'running'
        AND execution_lease_expires_at_ms <= ?`);
      for (const row of rows) update.run(now, this.#nextReplayOrder(), now, row.replay_id, now);
      return rows.length;
    }).immediate();
  }

  claimReplayOne(leaseDurationMs = 30_000): ReplayWorkItem | undefined {
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs <= 0 || leaseDurationMs > 300_000) {
      throw new RangeError("replay lease duration must be from 1 to 300000 ms");
    }
    const now = this.#clock();
    return this.#db.transaction((): ReplayWorkItem | undefined => {
      const row = this.#db.prepare(`SELECT * FROM replay_jobs WHERE state = 'queued' AND next_attempt_at_ms <= ?
        ORDER BY ready_order, replay_id LIMIT 1`).get(now) as {
          replay_id: string; semantics_revision: string; length: number; candidate_id: string;
          claimed_score: string; generation: number; attempts: number; failure_count: number; checkpoint: Buffer | null;
          checkpoint_ref_json: string | null; checkpoint_revision: number; ready_order: number;
        } | undefined;
      if (!row) return undefined;
      const generation = row.generation + 1;
      const leaseToken = this.#idFactory();
      const leaseExpiresAtMs = now + leaseDurationMs;
      if (!Number.isSafeInteger(leaseExpiresAtMs)) throw new RangeError("replay lease expiry exceeds safe clock range");
      this.#db.prepare(`UPDATE replay_jobs SET state = 'running', generation = ?, attempts = attempts + 1,
        execution_lease_token = ?, execution_lease_expires_at_ms = ?, updated_at_ms = ?
        WHERE replay_id = ? AND state = 'queued' AND generation = ?`)
        .run(generation, leaseToken, leaseExpiresAtMs, now, row.replay_id, row.generation);
      this.#db.prepare(`UPDATE outbox SET dispatched_at_ms = ? WHERE outbox_id = ? AND dispatched_at_ms IS NULL`)
        .run(now, `replay:${row.replay_id}`);
      return { replayId: row.replay_id, semanticsRevision: row.semantics_revision, length: row.length,
        candidateId: row.candidate_id, claimedScore: row.claimed_score, generation, attempts: row.attempts + 1,
        failureCount: row.failure_count,
        checkpoint: row.checkpoint,
        checkpointRef: row.checkpoint_ref_json === null ? null : validateObjectRef(JSON.parse(row.checkpoint_ref_json)),
        checkpointRevision: row.checkpoint_revision,
        leaseToken, leaseExpiresAtMs };
    }).immediate();
  }

  async readReplayCheckpoint(work: ReplayWorkItem): Promise<Buffer | null> {
    if (work.checkpointRef) {
      const bytes = await this.#objectStore.read(work.checkpointRef);
      if (bytes.byteLength !== work.checkpointRef.length) throw new Error("replay checkpoint object length changed during read");
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    return work.checkpoint;
  }

  async recordReplaySliceDurable(work: ReplayWorkItem, slice: ReplayResultSlice): Promise<"pending" | "replayed" | "rejected"> {
    if (slice.status !== "pending") return this.recordReplaySlice(work, slice);
    if (!slice.checkpoint || slice.checkpoint.length === 0) throw new RangeError("pending replay requires a versioned checkpoint");
    if (slice.checkpoint.byteLength > MAX_REPLAY_CHECKPOINT_BYTES) throw new RangeError("replay checkpoint exceeds the 32 MiB persistence limit");
    // Filesystem I/O precedes the fenced, short SQLite transaction. A stale write may leave an orphan object.
    const objectRef = await this.#objectStore.put(slice.checkpoint);
    return this.recordReplaySlice(work, slice, objectRef);
  }

  recordReplaySlice(work: ReplayWorkItem, slice: ReplayResultSlice, checkpointRef?: ObjectRef): "pending" | "replayed" | "rejected" {
    const status = slice.status;
    const actualScore = parseDecimalUint(slice.actualScore, "actualScore").toString();
    const steps = parseDecimalUint(slice.steps, "steps", UINT64_EXCLUSIVE_END).toString();
    const now = this.#clock();
    return this.#db.transaction((): "pending" | "replayed" | "rejected" => {
      const current = this.#db.prepare("SELECT * FROM replay_jobs WHERE replay_id = ?").get(work.replayId) as
        { state: string; generation: number; semantics_revision: string; length: number; candidate_id: string; claimed_score: string; execution_lease_token: string | null; execution_lease_expires_at_ms: number | null; checkpoint_revision: number } | undefined;
      if (!current || current.state !== "running" || current.generation !== work.generation ||
          current.execution_lease_token !== work.leaseToken || current.execution_lease_expires_at_ms === null || current.execution_lease_expires_at_ms <= now ||
          current.checkpoint_revision !== work.checkpointRevision ||
          current.semantics_revision !== work.semanticsRevision || current.length !== work.length ||
          current.candidate_id !== work.candidateId || current.claimed_score !== work.claimedScore) {
        throw new RangeError("replay worker result is stale or does not match its generation-fenced job");
      }
      if (status === "pending") {
        if (!slice.checkpoint || slice.checkpoint.length === 0) throw new RangeError("pending replay requires a versioned checkpoint");
        const refJson = checkpointRef === undefined ? null : JSON.stringify(validateObjectRef(checkpointRef));
        const readyOrder = this.#nextReplayOrder();
        this.#db.prepare(`UPDATE replay_jobs SET state = 'queued', checkpoint = ?, checkpoint_ref_json = ?,
          checkpoint_revision = checkpoint_revision + 1, ready_order = ?, failure_count = 0, execution_lease_token = NULL,
          execution_lease_expires_at_ms = NULL, next_attempt_at_ms = ?, updated_at_ms = ?
          WHERE replay_id = ? AND generation = ? AND state = 'running' AND execution_lease_token = ?
          AND execution_lease_expires_at_ms > ? AND checkpoint_revision = ?`)
          .run(checkpointRef === undefined ? slice.checkpoint : null, refJson, readyOrder, now, now, work.replayId, work.generation, work.leaseToken, now, work.checkpointRevision);
        return "pending";
      }
      if (status === "error") {
        const readyOrder = this.#nextReplayOrder();
        this.#db.prepare(`UPDATE replay_jobs SET state = 'queued', ready_order = ?, execution_lease_token = NULL,
          execution_lease_expires_at_ms = NULL, next_attempt_at_ms = ?, updated_at_ms = ?
          WHERE replay_id = ? AND generation = ? AND state = 'running' AND execution_lease_token = ?
          AND execution_lease_expires_at_ms > ? AND checkpoint_revision = ?`)
          .run(readyOrder, now + 1_000, now, work.replayId, work.generation, work.leaseToken, now, work.checkpointRevision);
        return "pending";
      }

      const verified = status === "halted" && actualScore === work.claimedScore;
      this.#db.prepare(`UPDATE replay_jobs SET state = ?, checkpoint = NULL, checkpoint_ref_json = NULL,
        checkpoint_revision = checkpoint_revision + 1, execution_lease_token = NULL,
        execution_lease_expires_at_ms = NULL, actual_score = ?, termination = ?,
        steps = ?, failure_count = 0, updated_at_ms = ? WHERE replay_id = ? AND generation = ? AND state = 'running'
        AND execution_lease_token = ? AND execution_lease_expires_at_ms > ? AND checkpoint_revision = ?`)
        .run(verified ? "replayed" : "rejected", actualScore, status, steps, now, work.replayId, work.generation, work.leaseToken, now, work.checkpointRevision);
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

  retryReplay(work: ReplayWorkItem): boolean {
    const now = this.#clock();
    return this.#db.transaction(() => {
      const current = this.#db.prepare(`SELECT failure_count FROM replay_jobs WHERE replay_id = ? AND state = 'running'
        AND generation = ? AND execution_lease_token = ? AND execution_lease_expires_at_ms > ?`)
        .get(work.replayId, work.generation, work.leaseToken, now) as { failure_count: number } | undefined;
      if (!current) return false;
      const delay = Math.min(60_000, 250 * (2 ** Math.min(current.failure_count, 8)));
      const readyOrder = this.#nextReplayOrder();
      const changed = this.#db.prepare(`UPDATE replay_jobs SET state = 'queued', execution_lease_token = NULL,
        execution_lease_expires_at_ms = NULL, failure_count = failure_count + 1, ready_order = ?,
        next_attempt_at_ms = ?, updated_at_ms = ? WHERE replay_id = ? AND state = 'running' AND generation = ?
        AND execution_lease_token = ? AND execution_lease_expires_at_ms > ?`)
        .run(readyOrder, now + delay, now, work.replayId, work.generation, work.leaseToken, now).changes;
      return changed === 1;
    }).immediate();
  }

  verifiedBest(semanticsRevision: string, length: number): { candidateId: string; score: string } | undefined {
    const row = this.#db.prepare(`SELECT candidate_id, score FROM verified_bests WHERE semantics_revision = ? AND length = ?`)
      .get(semanticsRevision, length) as { candidate_id: string; score: string } | undefined;
    return row ? { candidateId: row.candidate_id, score: row.score } : undefined;
  }

  #nextReplayOrder(): number {
    const row = this.#db.prepare("SELECT next_order FROM replay_schedule WHERE singleton = 1").get() as { next_order: number };
    if (!Number.isSafeInteger(row.next_order) || row.next_order >= Number.MAX_SAFE_INTEGER) throw new RangeError("replay queue sequence exhausted safe integer range");
    this.#db.prepare("UPDATE replay_schedule SET next_order = next_order + 1 WHERE singleton = 1").run();
    return row.next_order;
  }

  #refreshRunLifecycle(runId: string, now: number): void {
    const row = this.#db.prepare("SELECT * FROM run_lifecycle WHERE run_id = ?").get(runId) as RunLifecycleRow | undefined;
    if (!row) return;
    if (!(["created", "active", "paused"] as string[]).includes(row.state)) return;
    const expiry = row.expires_at_ms;
    if (expiry !== null && now >= expiry) {
      this.#db.prepare("UPDATE run_lifecycle SET state = 'expired' WHERE run_id = ?").run(runId);
    }
  }

  #returnOutstanding(runId: string, now: number, reason: "stopped" | "run-expired", limit = 128): number {
    const rows = this.#db.prepare(`SELECT j.* FROM jobs j LEFT JOIN returned_jobs r ON r.job_id = j.job_id
      WHERE j.run_id = ? AND j.state = 'leased' AND r.job_id IS NULL ORDER BY j.job_id LIMIT ?`).all(runId, limit) as JobRow[];
    let count = 0n;
    for (const job of rows) {
      this.#returnJob(job, now, reason);
      count += BigInt(job.end_id) - BigInt(job.start_id);
    }
    if (count > 0n) {
      const run = this.#db.prepare("SELECT allocated_candidates FROM runs WHERE run_id = ?").get(runId) as { allocated_candidates: string };
      const allocated = BigInt(run.allocated_candidates);
      if (allocated < count) throw new Error("returned run allowance would become negative");
      this.#db.prepare("UPDATE runs SET allocated_candidates = ? WHERE run_id = ?")
        .run((allocated - count).toString(), runId);
    }
    return rows.length;
  }

  #returnTerminalOutstanding(now: number, limit: number): number {
    const rows = this.#db.prepare(`SELECT j.*, l.state AS lifecycle_state FROM jobs j
      JOIN run_lifecycle l ON l.run_id = j.run_id
      LEFT JOIN returned_jobs r ON r.job_id = j.job_id
      WHERE j.state = 'leased' AND r.job_id IS NULL AND l.state IN ('stopped', 'expired', 'completed')
      ORDER BY j.job_id LIMIT ?`).all(limit) as Array<JobRow & { lifecycle_state: Run["state"] }>;
    for (const job of rows) this.#returnJob(job, now, job.lifecycle_state === "stopped" ? "stopped" : "run-expired");
    const byRun = new Map<string, bigint>();
    for (const job of rows) byRun.set(job.run_id, (byRun.get(job.run_id) ?? 0n) + BigInt(job.end_id) - BigInt(job.start_id));
    for (const [runId, count] of byRun) {
      const run = this.#db.prepare("SELECT allocated_candidates FROM runs WHERE run_id = ?").get(runId) as { allocated_candidates: string };
      const allocated = BigInt(run.allocated_candidates);
      if (allocated < count) throw new Error("returned run allowance would become negative");
      this.#db.prepare("UPDATE runs SET allocated_candidates = ? WHERE run_id = ?").run((allocated - count).toString(), runId);
    }
    return rows.length;
  }

  #returnJob(job: JobRow, now: number, reason: "expired" | "stopped" | "run-expired"): void {
    const generation = BigInt(job.generation) + 1n;
    if (generation > UINT64_MAX) throw new RangeError("lease generation exhausted uint64 space");
    const changed = this.#db.prepare(`UPDATE jobs SET generation = ?, lease_token = ?, lease_expires_at_ms = ?
      WHERE job_id = ? AND generation = ? AND state = 'leased'
        AND NOT EXISTS (SELECT 1 FROM returned_jobs WHERE job_id = jobs.job_id)`)
      .run(generation.toString(), this.#idFactory(), now, job.job_id, job.generation).changes;
    if (changed !== 1) return;
    this.#db.prepare("INSERT INTO returned_jobs (job_id, returned_at_ms, reason) VALUES (?, ?, ?)")
      .run(job.job_id, now, reason);
    this.#db.prepare(`INSERT INTO ready_intervals
      (ready_id, campaign_id, start_id, end_id, generation, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(this.#idFactory(), job.campaign_id, job.start_id, job.end_id, generation.toString(), now);
    this.#adjustOutstanding(job.run_id, -1, -(BigInt(job.end_id) - BigInt(job.start_id)));
  }

  #returnExpiredLeases(now: number, limit = 32, runId?: string): number {
    const rows = (runId === undefined
      ? this.#db.prepare(`SELECT j.* FROM jobs j JOIN run_lifecycle l ON l.run_id = j.run_id
          LEFT JOIN returned_jobs r ON r.job_id = j.job_id
          WHERE j.state = 'leased' AND r.job_id IS NULL AND j.lease_expires_at_ms <= ?
            AND l.state IN ('created', 'active') ORDER BY j.lease_expires_at_ms, j.job_id LIMIT ?`).all(now, limit)
      : this.#db.prepare(`SELECT j.* FROM jobs j JOIN run_lifecycle l ON l.run_id = j.run_id
          LEFT JOIN returned_jobs r ON r.job_id = j.job_id
          WHERE j.run_id = ? AND j.state = 'leased' AND r.job_id IS NULL AND j.lease_expires_at_ms <= ?
            AND l.state IN ('created', 'active') ORDER BY j.lease_expires_at_ms, j.job_id LIMIT ?`).all(runId, now, limit)) as JobRow[];
    for (const job of rows) {
      this.#returnJob(job, now, "expired");
      const run = this.#db.prepare("SELECT allocated_candidates FROM runs WHERE run_id = ?").get(job.run_id) as { allocated_candidates: string };
      const count = BigInt(job.end_id) - BigInt(job.start_id);
      const allocated = BigInt(run.allocated_candidates);
      if (allocated < count) throw new Error("expired run allowance would become negative");
      this.#db.prepare("UPDATE runs SET allocated_candidates = ? WHERE run_id = ?")
        .run((allocated - count).toString(), job.run_id);
    }
    return rows.length;
  }

  #outstandingCount(runId: string): number {
    const row = this.#db.prepare("SELECT outstanding_units AS count FROM run_lifecycle WHERE run_id = ?")
      .get(runId) as { count: number } | undefined;
    return row?.count ?? 0;
  }

  #adjustOutstanding(runId: string, unitsDelta: number, candidatesDelta: bigint): void {
    const row = this.#db.prepare(`SELECT outstanding_units, outstanding_candidates FROM run_lifecycle WHERE run_id = ?`)
      .get(runId) as { outstanding_units: number; outstanding_candidates: string } | undefined;
    if (!row) throw new Error("run lifecycle record is missing while updating reservation counters");
    const units = row.outstanding_units + unitsDelta;
    const candidates = BigInt(row.outstanding_candidates) + candidatesDelta;
    if (!Number.isSafeInteger(units) || units < 0 || candidates < 0n || candidates > UINT64_EXCLUSIVE_END) {
      throw new Error("outstanding reservation counters would leave their valid range");
    }
    this.#db.prepare(`UPDATE run_lifecycle SET outstanding_units = ?, outstanding_candidates = ? WHERE run_id = ?`)
      .run(units, candidates.toString(), runId);
  }

  #refreshCompletion(runId: string): void {
    const lifecycle = this.#db.prepare("SELECT state FROM run_lifecycle WHERE run_id = ?").get(runId) as
      { state: Run["state"] } | undefined;
    if (!lifecycle || !(lifecycle.state === "created" || lifecycle.state === "active" || lifecycle.state === "paused")) return;
    const run = this.#db.prepare("SELECT candidate_allowance, allocated_candidates FROM runs WHERE run_id = ?").get(runId) as
      { candidate_allowance: string; allocated_candidates: string };
    if (BigInt(run.allocated_candidates) >= BigInt(run.candidate_allowance) && this.#outstandingCount(runId) === 0) {
      this.#db.prepare("UPDATE run_lifecycle SET state = 'completed' WHERE run_id = ?").run(runId);
    }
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
