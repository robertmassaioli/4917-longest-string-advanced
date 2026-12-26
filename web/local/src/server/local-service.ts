import { createHash, randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { FileObjectStore } from "../stores/file-object-store.ts";
import { MAX_REPLAY_CHECKPOINT_BYTES } from "../replay/replay-limits.ts";
import { validateObjectRef, type ObjectRef, type ObjectStore } from "../../../../coordinator/core/object-store.ts";
import {
  candidateSpaceSize,
  candidatePrefixRangeEnd,
  CANDIDATE_RANGE_LEASE_DURATION_MS,
  CANDIDATE_RANGE_SIZE,
  canonicalUnitResultBytes,
  parseAssignedInterval,
  parseCanonicalUnitResult,
  parseDecimalUint,
  canonicalRangeFindingBytes,
  UINT64_EXCLUSIVE_END,
  UINT64_MAX,
  type AssignedInterval,
  type CanonicalUnitResult,
} from "../../../../shared/domain.ts";
import type {
  Campaign,
  EvidenceWinnerPage,
  LeaseOutcome,
  LeaseRequest,
  ReportEvidenceStatus,
  AccountCampaignEvidenceSummary,
  AccountCampaignEvidencePage,
  AccountCampaignListOptions,
  AccountCampaignReceiptPage,
  AccountCampaignStatus,
  AccountCampaignStatusOptions,
  RequestCandidateRangesInput,
  SubmissionReceipt,
  SubmitUnitResultInput,
} from "../../../../coordinator/core/contracts.ts";
import type { ApplicationPort } from "../../../../coordinator/core/application-port.ts";
import { CandidateRangeValidationService } from "./candidate-range-validation.ts";
import { readRangeStatus, readRecentRanges } from "./range-status.ts";
import { HOUR_MS, MINUTE_MS, StorageMaintenance, checkpointWal, incrementalVacuum } from "./storage-maintenance.ts";
import { deleteExpiredRecords } from "./expiring-records.ts";
import { computeStorageStatus, tableReport, type StorageStatus } from "./storage-limits.ts";
import { DEFAULT_MAX_RANGES_IN_PROGRESS, SETTLED_RANGE_GRACE_MS, compactSettledRanges, installRangeCompactionSchema, isRangeSettled, liveRangeCount } from "./range-compaction.ts";
import type { ReceiptCommand, ReceiptStore } from "../../../../coordinator/core/receipt-store.ts";
import { generalizeCertifiedSuffixRange } from "../../../../coordinator/core/certified-suffix-generalizer.ts";
import { generalizedCandidateFamilies, pageGeneralizedCandidateFamily } from "../../../../coordinator/core/generalized-candidate-family.ts";
import { SqliteLeaderboardProductStore, type AcceptedLeaderboardProgram } from "../stores/leaderboard-product-store.ts";

const LEASE_REQUEST_RETRY_GRACE_MS = 24 * 60 * 60 * 1000;

export type {
  Campaign,
  LeaseOutcome,
  LeaseRequest,
  ReportEvidenceStatus,
  SubmissionReceipt,
  SubmitUnitResultInput,
} from "../../../../coordinator/core/contracts.ts";

export interface LocalServiceOptions {
  clock?: () => number;
  idFactory?: () => string;
  objectStore?: ObjectStore;
  /** Runtime mode: lease only ranges already screened into ready_intervals. */
  preparedCandidateRangesOnly?: boolean;
  /** How long an accepted range keeps its detail before compaction (Proposal 046); default one hour. */
  settledRangeGraceMs?: number;
  /** New ranges are refused while this many validation ranges are live (Proposal 046); default 200,000. */
  maxRangesInProgress?: number;
  /** Disk usage for the database's volume. The runtime supplies the real one; without it free disk is not checked. */
  diskProbe?: () => { freeBytes: number; totalBytes: number } | null;
  /** New ranges stop below this share of free disk when a disk probe is given (Proposal 046, Q5); default 10%. */
  minFreeDiskFraction?: number;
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

interface JobRow {
  job_id: string;
  campaign_id: string;
  account_id: string;
  length: number;
  start_id: string;
  end_id: string;
  generation: string;
  lease_token: string;
  lease_expires_at_ms: number;
  state: "leased" | "submitted";
  semantics_revision: string;
  build_id: string;
  validation_range_id?: string | null;
  validation_job_id?: string | null;
  validation_role?: "primary" | "replay" | "tie_break" | null;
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

function encodeAccountCampaignCursor(scope: string, lastJobId: string): string {
  return Buffer.from(JSON.stringify({ v: 1, scope, lastJobId }), "utf8").toString("base64url");
}

function decodeAccountCampaignCursor(scope: string, cursor: string): string {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    if (parsed.v !== 1 || parsed.scope !== scope || typeof parsed.lastJobId !== "string" || !parsed.lastJobId)
      throw new Error();
    return parsed.lastJobId;
  } catch {
    throw new RangeError("status cursor is invalid or belongs to another account/campaign");
  }
}

function accountCampaignListLimit(value: number | undefined): number {
  if (value === undefined) return 100;
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("run list page size must be a positive safe integer");
  return Math.min(value, 100);
}
function encodeAccountCampaignListCursor(scope: string, kind: "receipts" | "evidence", receivedAtMs: number, submissionId: string): string {
  return Buffer.from(JSON.stringify({ v: 1, scope, kind, receivedAtMs, submissionId }), "utf8").toString("base64url");
}
function decodeAccountCampaignListCursor(scope: string, kind: "receipts" | "evidence", cursor?: string): { receivedAtMs: number; submissionId: string } | undefined {
  if (cursor === undefined) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    if (parsed.v !== 1 || parsed.scope !== scope || parsed.kind !== kind || !Number.isSafeInteger(parsed.receivedAtMs) ||
        typeof parsed.submissionId !== "string" || !parsed.submissionId) throw new Error();
    return { receivedAtMs: parsed.receivedAtMs as number, submissionId: parsed.submissionId };
  } catch { throw new RangeError("list cursor is invalid or belongs to another account/campaign/list"); }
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
  // Canonical domain results carry coordinator validation state. It is part
  // of durable receipt state, but never part of the worker submission/hash.
  const workerResult = value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "validation"))
    : value;
  const canonical = parseCanonicalUnitResult(workerResult, assignment);
  return createHash("sha256").update(canonicalUnitResultBytes(canonical, assignment), "utf8").digest("hex");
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
  readonly #candidateValidation: CandidateRangeValidationService;
  readonly #leaderboardProducts: SqliteLeaderboardProductStore;
  readonly #preparedCandidateRangesOnly: boolean;
  readonly #storage: StorageMaintenance;
  readonly #settledRangeGraceMs: number;
  readonly #databasePath: string;
  #storageStatus?: { status: StorageStatus; atMs: number };
  readonly #maxRangesInProgress: number;
  readonly #diskProbe?: () => { freeBytes: number; totalBytes: number } | null;
  readonly #minFreeDiskFraction?: number;

  constructor(path: string, options: LocalServiceOptions = {}) {
    this.#clock = options.clock ?? Date.now;
    this.#preparedCandidateRangesOnly = options.preparedCandidateRangesOnly ?? false;
    this.#idFactory = options.idFactory ?? randomUUID;
    this.#databasePath = path;
    this.#settledRangeGraceMs = options.settledRangeGraceMs ?? SETTLED_RANGE_GRACE_MS;
    this.#maxRangesInProgress = options.maxRangesInProgress ?? DEFAULT_MAX_RANGES_IN_PROGRESS;
    this.#diskProbe = options.diskProbe;
    this.#minFreeDiskFraction = options.minFreeDiskFraction;
    if (!Number.isSafeInteger(this.#settledRangeGraceMs) || this.#settledRangeGraceMs < 0) throw new RangeError("settledRangeGraceMs must be a non-negative integer");
    if (!Number.isSafeInteger(this.#maxRangesInProgress) || this.#maxRangesInProgress < 1) throw new RangeError("maxRangesInProgress must be positive");
    this.#objectStore = options.objectStore ?? new FileObjectStore(`${path}.objects`);
    this.#db = new Database(path);
    this.#db.pragma("journal_mode = WAL");
    this.#db.pragma("synchronous = FULL");
    this.#db.pragma("foreign_keys = ON");
    this.#db.pragma("busy_timeout = 5000");
    this.#removeLegacyGuestSchema();
    this.#removeLegacyRunSchema();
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
        dispatch_changed_by TEXT,
        ready_range_target INTEGER NOT NULL DEFAULT 100 CHECK (ready_range_target BETWEEN 10 AND 10000),
        generalized_range_count TEXT NOT NULL DEFAULT '0',
        generalized_candidate_count TEXT NOT NULL DEFAULT '0',
        ready_range_target_version INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS campaign_admin_events (
        event_id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        actor_account_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('paused', 'resumed')),
        reason TEXT NOT NULL,
        occurred_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS certified_evaluators (
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id), semantics_revision TEXT NOT NULL,
        build_id TEXT NOT NULL, backend TEXT NOT NULL, platform TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
        certified_by TEXT NOT NULL, certified_at_ms INTEGER NOT NULL, reason TEXT NOT NULL,
        PRIMARY KEY(campaign_id, semantics_revision, build_id), CHECK(enabled IN (0,1))
      );
      CREATE TABLE IF NOT EXISTS certified_evaluator_events (
        event_id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, semantics_revision TEXT NOT NULL,
        build_id TEXT NOT NULL, backend TEXT NOT NULL, platform TEXT NOT NULL, actor_account_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('certified','revoked')), reason TEXT NOT NULL, occurred_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        job_id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        account_id TEXT NOT NULL,
        length INTEGER NOT NULL,
        start_id TEXT NOT NULL,
        end_id TEXT NOT NULL,
        generation TEXT NOT NULL,
        lease_token TEXT NOT NULL,
        lease_expires_at_ms INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('leased', 'submitted')),
        semantics_revision TEXT NOT NULL,
        build_id TEXT NOT NULL,
        validation_range_id TEXT,
        validation_job_id TEXT,
        validation_role TEXT CHECK (validation_role IS NULL OR validation_role IN ('primary','replay','tie_break')),
        CHECK (start_id <> end_id)
      );
      CREATE INDEX IF NOT EXISTS jobs_expired_by_account_campaign
        ON jobs(account_id, campaign_id, state, lease_expires_at_ms);
      CREATE INDEX IF NOT EXISTS jobs_outstanding_by_account_campaign
        ON jobs(account_id, campaign_id, state, job_id);
      CREATE INDEX IF NOT EXISTS jobs_outstanding_global
        ON jobs(state, account_id, job_id);
      CREATE INDEX IF NOT EXISTS jobs_expired_global
        ON jobs(state, lease_expires_at_ms, job_id);
      CREATE TABLE IF NOT EXISTS returned_jobs (
        job_id TEXT PRIMARY KEY REFERENCES jobs(job_id),
        returned_at_ms INTEGER NOT NULL,
        reason TEXT NOT NULL CHECK (reason = 'expired')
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
      CREATE TABLE IF NOT EXISTS candidate_screening_claims (
        claim_id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        start_id TEXT NOT NULL,
        end_id TEXT NOT NULL,
        evaluator_build_id TEXT NOT NULL,
        semantics_revision TEXT NOT NULL,
        claimed_at_ms INTEGER NOT NULL,
        lease_expires_at_ms INTEGER NOT NULL,
        UNIQUE(campaign_id, start_id)
      );
      CREATE INDEX IF NOT EXISTS candidate_screening_claims_by_campaign
        ON candidate_screening_claims(campaign_id, lease_expires_at_ms);
      CREATE TABLE IF NOT EXISTS generalized_candidate_coverage (
        coverage_id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        range_start TEXT NOT NULL,
        range_end TEXT NOT NULL,
        representative_id TEXT NOT NULL,
        termination TEXT NOT NULL CHECK (termination IN ('halted','cycle')),
        output_characters TEXT NOT NULL,
        steps TEXT NOT NULL,
        access_mask INTEGER NOT NULL,
        output_operand_mask INTEGER NOT NULL,
        proof_id TEXT NOT NULL,
        evaluator_build_id TEXT NOT NULL,
        semantics_revision TEXT NOT NULL,
        screened_at_ms INTEGER NOT NULL,
        UNIQUE(campaign_id, range_start, range_end)
      );
      CREATE INDEX IF NOT EXISTS generalized_candidate_coverage_by_campaign
        ON generalized_candidate_coverage(campaign_id, screened_at_ms, coverage_id);
      CREATE TABLE IF NOT EXISTS candidate_screening_metrics (
        campaign_id TEXT PRIMARY KEY REFERENCES campaigns(campaign_id),
        status TEXT NOT NULL DEFAULT 'starting',
        last_latency_ms INTEGER,
        last_screened_at_ms INTEGER,
        last_error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        timeouts INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS campaign_inventory_events (
        event_id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        actor_account_id TEXT NOT NULL,
        previous_target INTEGER NOT NULL,
        target INTEGER NOT NULL,
        version INTEGER NOT NULL,
        reason TEXT NOT NULL,
        occurred_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lease_requests (
        account_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        job_id TEXT NOT NULL REFERENCES jobs(job_id),
        generation TEXT NOT NULL,
        lease_token TEXT NOT NULL,
        lease_expires_at_ms INTEGER NOT NULL,
        PRIMARY KEY (account_id, request_id)
      );
      CREATE TABLE IF NOT EXISTS lease_request_tombstones (
        account_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        retry_until_ms INTEGER NOT NULL,
        PRIMARY KEY (account_id, request_id)
      );
      CREATE INDEX IF NOT EXISTS lease_request_tombstones_by_expiry
        ON lease_request_tombstones(retry_until_ms, account_id, request_id);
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
      CREATE TABLE IF NOT EXISTS accepted_submission_tombstones (
        submission_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        generation TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        account_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        received_at_ms INTEGER NOT NULL
      );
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
      ["dispatch_changed_at_ms", "INTEGER"], ["dispatch_changed_by", "TEXT"], ["ready_range_target", "INTEGER NOT NULL DEFAULT 100"],
      ["generalized_range_count", "TEXT NOT NULL DEFAULT '0'"], ["generalized_candidate_count", "TEXT NOT NULL DEFAULT '0'"],
      ["ready_range_target_version", "INTEGER NOT NULL DEFAULT 1"]]) {
      if (!campaignColumns.some(column => column.name === name)) this.#db.exec(`ALTER TABLE campaigns ADD COLUMN ${name} ${definition}`);
    }
    const inventoryEventColumns = this.#db.prepare("PRAGMA table_info(campaign_inventory_events)").all() as Array<{ name: string }>;
    for (const [name, definition] of [["previous_target", "INTEGER NOT NULL DEFAULT 100"], ["version", "INTEGER NOT NULL DEFAULT 1"],
      ["reason", "TEXT NOT NULL DEFAULT 'Legacy inventory target update'"]]) {
      if (!inventoryEventColumns.some(column => column.name === name)) this.#db.exec(`ALTER TABLE campaign_inventory_events ADD COLUMN ${name} ${definition}`);
    }
    const screeningClaimColumns = this.#db.prepare("PRAGMA table_info(candidate_screening_claims)").all() as Array<{ name: string }>;
    for (const [name, definition] of [["evaluator_build_id", "TEXT NOT NULL DEFAULT 'legacy'"], ["semantics_revision", "TEXT NOT NULL DEFAULT 'legacy'"]]) {
      if (!screeningClaimColumns.some(column => column.name === name)) this.#db.exec(`ALTER TABLE candidate_screening_claims ADD COLUMN ${name} ${definition}`);
    }
    const jobColumns = this.#db.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>;
    if (!jobColumns.some(column => column.name === "validation_range_id")) this.#db.exec("ALTER TABLE jobs ADD COLUMN validation_range_id TEXT");
    if (!jobColumns.some(column => column.name === "validation_job_id")) this.#db.exec("ALTER TABLE jobs ADD COLUMN validation_job_id TEXT");
    if (!jobColumns.some(column => column.name === "validation_role")) this.#db.exec("ALTER TABLE jobs ADD COLUMN validation_role TEXT");
    this.#db.exec("CREATE INDEX IF NOT EXISTS jobs_by_validation_range ON jobs(validation_range_id, validation_role, job_id)");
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
    // Legacy certificate rows are redundant with the durable campaign cursor.
    // Validate that every persisted skip is already behind that cursor before
    // retiring the table, so a corrupt/incomplete legacy migration fails safe.
    const hasCertifiedSuffixRanges = this.#db.prepare(`SELECT 1 FROM sqlite_master
      WHERE type = 'table' AND name = 'certified_suffix_ranges'`).get();
    if (hasCertifiedSuffixRanges) {
      this.#db.transaction(() => {
        const legacyCertificates = this.#db.prepare(`SELECT c.campaign_id, c.end_id, p.next_id
          FROM certified_suffix_ranges c LEFT JOIN campaigns p ON p.campaign_id = c.campaign_id`).all() as
          Array<{ campaign_id: string; end_id: string; next_id: string | null }>;
        for (const certificate of legacyCertificates) {
          if (certificate.next_id === null || BigInt(certificate.next_id) < BigInt(certificate.end_id)) {
            throw new Error(`campaign ${certificate.campaign_id} cursor precedes a persisted certified suffix range`);
          }
        }
        this.#db.exec("DROP TABLE certified_suffix_ranges");
      }).immediate();
    }
    const startupNow = this.#clock();
    this.#db.transaction(() => this.#maintainLeaseRequestRecords(startupNow, 128)).immediate();
    this.#db.prepare(`UPDATE replay_jobs SET execution_lease_expires_at_ms = ?
      WHERE state = 'running' AND execution_lease_expires_at_ms IS NULL`).run(startupNow);
    this.#candidateValidation = new CandidateRangeValidationService(this.#db, { clock: this.#clock, idFactory: this.#idFactory });
    installRangeCompactionSchema(this.#db);
    this.#leaderboardProducts = new SqliteLeaderboardProductStore(this.#db);
    this.#storage = new StorageMaintenance(this.#db, { clock: this.#clock });
    this.#storage.register({ name: "wal-checkpoint", intervalMs: 5 * MINUTE_MS, run: () => checkpointWal(this.#db) });
    this.#storage.register({ name: "incremental-vacuum", intervalMs: HOUR_MS, run: () => incrementalVacuum(this.#db) });
    this.#storage.register({ name: "range-compaction", intervalMs: MINUTE_MS,
      run: now => compactSettledRanges(this.#db, now, { graceMs: this.#settledRangeGraceMs }) });
    this.#storage.register({ name: "expired-records", intervalMs: MINUTE_MS, run: now => deleteExpiredRecords(this.#db, now) });
    this.#storage.register({ name: "storage-limits", intervalMs: MINUTE_MS, run: () => {
      const previous = this.#storageStatus?.status;
      const status = this.storageStatus(true);
      if (status.leasingStoppedReason && status.leasingStoppedReason !== previous?.leasingStoppedReason)
        console.warn(`New candidate ranges are paused: ${status.leasingStoppedReason}`);
      if (!status.leasingStoppedReason && previous?.leasingStoppedReason) console.info("New candidate ranges are handed out again; storage is within its limits");
      for (const warning of status.warnings) if (!previous?.warnings.includes(warning)) console.warn(`Storage warning: ${warning}`);
      return { databaseBytes: status.databaseBytes, walBytes: status.walBytes, warnings: status.warnings.length, stopped: !!status.leasingStoppedReason };
    } });
    this.#storage.register({ name: "storage-report", intervalMs: HOUR_MS,
      run: () => ({ tables: JSON.stringify(tableReport(this.#db).slice(0, 50)) }) });
    const objectStore = this.#objectStore;
    if (objectStore instanceof FileObjectStore) {
      const referenced = this.#db.prepare("SELECT 1 FROM replay_jobs WHERE json_extract(checkpoint_ref_json, '$.sha256')=? LIMIT 1");
      this.#storage.register({ name: "replay-checkpoint-objects", intervalMs: HOUR_MS,
        run: now => objectStore.sweepUnreferenced(sha256 => !!referenced.get(sha256), HOUR_MS, 1_000, now) });
    }
  }

  /** Pre-production policy: discard guest-owned work before retiring its principal. */
  #removeLegacyGuestSchema(): void {
    const tables = (this.#db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{name:string}>).map(row => row.name);
    const hasLegacyRuns = tables.includes("runs") && (this.#db.pragma("table_info(runs)") as Array<{name:string}>).some(column => column.name === "guest_id");
    if (!hasLegacyRuns && !tables.includes("guests") && !tables.includes("guest_sessions")) return;
    const children = new Map<string, string[]>();
    for (const table of tables) {
      const refs = this.#db.pragma(`foreign_key_list("${table.replaceAll('"', '""')}")`) as Array<{table:string}>;
      for (const ref of refs) children.set(ref.table, [...(children.get(ref.table) ?? []), table]);
    }
    const closure = new Set<string>(hasLegacyRuns ? ["runs"] : []);
    for (const parent of closure) for (const child of children.get(parent) ?? []) closure.add(child);
    const ordered: string[] = [];
    const seen = new Set<string>();
    const visit = (table: string) => { if (seen.has(table)) return; seen.add(table);
      for (const child of children.get(table) ?? []) if (closure.has(child)) visit(child);
      ordered.push(table);
    };
    for (const table of closure) visit(table);
    this.#db.pragma("foreign_keys = OFF");
    try {
      this.#db.transaction(() => {
        for (const table of ordered) this.#db.exec(`DROP TABLE IF EXISTS "${table.replaceAll('"', '""')}"`);
        this.#db.exec("DROP TABLE IF EXISTS guest_sessions; DROP TABLE IF EXISTS guests;");
      }).immediate();
    } finally { this.#db.pragma("foreign_keys = ON"); }
  }

  /** Migrate account-owned jobs off their former run parent before starting the run-free schema. */
  #removeLegacyRunSchema(): void {
    const tables = new Set((this.#db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{name:string}>).map(row => row.name));
    if (!tables.has("jobs")) return;
    const columns = this.#db.pragma("table_info(jobs)") as Array<{ name: string }>;
    if (columns.some(column => column.name === "account_id")) {
      this.#db.pragma("foreign_keys = OFF");
      try {
        this.#db.transaction(() => {
          const requestColumns = tables.has("lease_requests")
            ? this.#db.pragma("table_info(lease_requests)") as Array<{ name: string }>
            : [];
          if (tables.has("lease_requests") && !requestColumns.some(column => column.name === "account_id")) {
            this.#db.exec(`CREATE TABLE lease_requests_account_owned (
              account_id TEXT NOT NULL, request_id TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(job_id),
              generation TEXT NOT NULL, lease_token TEXT NOT NULL, lease_expires_at_ms INTEGER NOT NULL,
              PRIMARY KEY (account_id, request_id)
            )`);
            this.#db.exec(`INSERT OR IGNORE INTO lease_requests_account_owned
              (account_id, request_id, job_id, generation, lease_token, lease_expires_at_ms)
              SELECT j.account_id, r.request_id, r.job_id, r.generation, r.lease_token, r.lease_expires_at_ms
              FROM lease_requests r JOIN jobs j ON j.job_id = r.job_id`);
            this.#db.exec("DROP TABLE lease_requests; ALTER TABLE lease_requests_account_owned RENAME TO lease_requests;");
          }
          this.#db.exec("DROP TABLE IF EXISTS run_lifecycle; DROP TABLE IF EXISTS runs;");
        }).immediate();
      }
      finally { this.#db.pragma("foreign_keys = ON"); }
      return;
    }
    if (!tables.has("runs")) throw new Error("legacy jobs have no account-owned run records to migrate");
    this.#db.pragma("foreign_keys = OFF");
    try {
      this.#db.transaction(() => {
        this.#db.exec(`CREATE TABLE jobs_account_owned (
          job_id TEXT PRIMARY KEY,
          campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
          account_id TEXT NOT NULL,
          length INTEGER NOT NULL, start_id TEXT NOT NULL, end_id TEXT NOT NULL,
          generation TEXT NOT NULL, lease_token TEXT NOT NULL, lease_expires_at_ms INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('leased', 'submitted')),
          semantics_revision TEXT NOT NULL, build_id TEXT NOT NULL,
          CHECK (start_id <> end_id)
        )`);
        this.#db.exec(`INSERT INTO jobs_account_owned
          (job_id, campaign_id, account_id, length, start_id, end_id, generation, lease_token,
           lease_expires_at_ms, state, semantics_revision, build_id)
          SELECT j.job_id, j.campaign_id, r.account_id, j.length, j.start_id, j.end_id, j.generation,
           j.lease_token, j.lease_expires_at_ms, j.state, j.semantics_revision, j.build_id
          FROM jobs j JOIN runs r ON r.run_id = j.run_id`);
        this.#db.exec("DROP TABLE jobs; ALTER TABLE jobs_account_owned RENAME TO jobs;");
        if (tables.has("lease_requests")) {
          this.#db.exec(`CREATE TABLE lease_requests_account_owned (
            account_id TEXT NOT NULL, request_id TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(job_id),
            generation TEXT NOT NULL, lease_token TEXT NOT NULL, lease_expires_at_ms INTEGER NOT NULL,
            PRIMARY KEY (account_id, request_id)
          )`);
          this.#db.exec(`INSERT OR IGNORE INTO lease_requests_account_owned
            (account_id, request_id, job_id, generation, lease_token, lease_expires_at_ms)
            SELECT j.account_id, r.request_id, r.job_id, r.generation, r.lease_token, r.lease_expires_at_ms
            FROM lease_requests r JOIN jobs j ON j.job_id = r.job_id`);
          this.#db.exec("DROP TABLE lease_requests; ALTER TABLE lease_requests_account_owned RENAME TO lease_requests;");
        }
        this.#db.exec("DROP TABLE IF EXISTS run_lifecycle; DROP TABLE runs;");
      }).immediate();
    } finally { this.#db.pragma("foreign_keys = ON"); }
  }

  /** Storage use against the budget; cached for a minute so the lease path stays cheap (Proposal 046). */
  storageStatus(refresh = false): StorageStatus {
    const now = this.#clock();
    if (!refresh && this.#storageStatus && now - this.#storageStatus.atMs < MINUTE_MS) return this.#storageStatus.status;
    const objectStore = this.#objectStore;
    const status = computeStorageStatus({ db: this.#db, databasePath: this.#databasePath, liveRanges: liveRangeCount(this.#db),
      maxRangesInProgress: this.#maxRangesInProgress, settledRangeGraceMs: this.#settledRangeGraceMs, nowMs: now,
      ...(objectStore instanceof FileObjectStore ? { objectStoreUsage: () => objectStore.usage() } : {}), disk: this.#diskProbe,
      ...(this.#minFreeDiskFraction === undefined ? {} : { minFreeDiskFraction: this.#minFreeDiskFraction }) });
    this.#storageStatus = { status, atMs: now };
    return status;
  }

  /** The administrator console's storage panel: limits, the last run of each task and the latest table report. */
  storageOverview() {
    const runs = this.#storage.runs();
    const report = runs.find(run => run.task === "storage-report");
    let tables: Array<{ table: string; bytes: number; rows: number }> = [];
    try { tables = typeof report?.result.tables === "string" ? JSON.parse(report.result.tables) : []; } catch { tables = []; }
    return { status: this.storageStatus(), tasks: runs.map(run => ({ task: run.task, lastRunAt: new Date(run.lastRunMs).toISOString(),
      durationMs: run.durationMs, error: run.error ?? null, result: run.task === "storage-report" ? {} : run.result })),
      tables, tablesObservedAt: report ? new Date(report.lastRunMs).toISOString() : null };
  }

  /** Run the storage tasks that are due (Proposal 046). The runtime calls this about once a minute. */
  runStorageMaintenance() { return this.#storage.tick(); }
  storageMaintenanceRuns() { return this.#storage.runs(); }

  close(): void {
    this.#candidateValidation.close();
    this.#leaderboardProducts.close();
    this.#db.close();
  }

  /**
   * Persist an upstream terminal range decision before deleting the jobs it
   * accepted. This is deliberately not called by replay completion: replaying
   * a claimed candidate validates that candidate, not range agreement.
   */
  commitAcceptedRangeProduct(input: {
    decisionId: string;
    campaignId: string;
    semanticsRevision: string;
    acceptedJobIds: string[];
    programs: AcceptedLeaderboardProgram[];
  }): "committed" | "already-committed" {
    return this.#leaderboardProducts.commitAcceptedRange({ ...input, committedAtMs: this.#clock() });
  }

  ensureAccount(accountId: string, trusted = false) { return this.#candidateValidation.ensureAccount(accountId, trusted); }
  account(accountId: string) { return this.#candidateValidation.account(accountId); }
  createRange(rangeId: string, primaryJobId?: string) { return this.#candidateValidation.createRange(rangeId, primaryJobId); }
  range(rangeId: string) { return this.#candidateValidation.range(rangeId); }
  job(jobId: string) { return this.#candidateValidation.job(jobId); }
  jobs(rangeId: string) { return this.#candidateValidation.jobs(rangeId); }
  assign(rangeId: string, role: "primary" | "replay" | "tie_break", accountId: string, leaseMs: number, jobId?: string) { return this.#candidateValidation.assign(rangeId, role, accountId, leaseMs, jobId); }
  expire(jobId: string, generation: number) { return this.#candidateValidation.expire(jobId, generation); }
  submitValidation(jobId: string, generation: number, finding: string, valid: boolean, receivedAtMs?: number) { return this.#candidateValidation.submitValidation(jobId, generation, finding, valid, receivedAtMs); }
  adminSelect(rangeId: string, jobId: string) {
    return this.#db.transaction(() => {
      this.#candidateValidation.adminSelect(rangeId, jobId);
      this.#commitAcceptedRangeIfReady(rangeId);
    }).immediate();
  }
  adminRejectAllAndRestart(rangeId: string) { return this.#candidateValidation.adminRejectAllAndRestart(rangeId); }
  cleanup(rangeId: string, ingestionComplete: boolean) { return this.#candidateValidation.cleanup(rangeId, ingestionComplete); }
  markIngestionComplete(rangeId: string) { return this.#candidateValidation.markIngestionComplete(rangeId); }
  cleanupEligible(limit = 100) { return this.#candidateValidation.cleanupEligible(limit); }
  rawPresent(jobId: string) { return this.#candidateValidation.rawPresent(jobId); }
  cycleHistory(rangeId: string) { return this.#candidateValidation.cycleHistory(rangeId); }

  /** Refresh the validation trust mirror from the authoritative account table before leasing. */
  #syncCandidateValidationTrust(accountId: string): void {
    const authTable = this.#db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_authorization'`).get();
    if (!authTable) {
      // Isolated application-service use (for example, tests without account auth)
      // keeps its explicitly configured validation-account state.
      this.#candidateValidation.ensureAccountIfMissing(accountId);
      return;
    }
    const authorization = this.#db.prepare(`SELECT trust_status FROM account_authorization WHERE account_id=?`).get(accountId) as
      { trust_status: string } | undefined;
    if (!authorization) {
      this.#candidateValidation.ensureAccountIfMissing(accountId);
      return;
    }
    this.#candidateValidation.ensureAccount(accountId, authorization.trust_status === "trusted");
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

  listCertifiedEvaluators(campaignId: string): Array<{ semanticsRevision: string; buildId: string; backend: string; platform: string; enabled: boolean; certifiedAt: string }> {
    requireText(campaignId, "campaignId");
    return (this.#db.prepare(`SELECT semantics_revision,build_id,backend,platform,enabled,certified_at_ms
      FROM certified_evaluators WHERE campaign_id=? ORDER BY certified_at_ms DESC,build_id`).all(campaignId) as
      Array<{ semantics_revision: string; build_id: string; backend: string; platform: string; enabled: number; certified_at_ms: number }>).map(row => ({
        semanticsRevision: row.semantics_revision, buildId: row.build_id, backend: row.backend, platform: row.platform,
        enabled: row.enabled === 1, certifiedAt: isoTime(row.certified_at_ms),
      }));
  }

  certifiedEvaluator(campaignId: string, identity: { semanticsRevision: string; buildId: string }) {
    const row = this.#db.prepare(`SELECT semantics_revision,build_id,backend,platform,enabled,certified_at_ms
      FROM certified_evaluators WHERE campaign_id=? AND semantics_revision=? AND build_id=? AND enabled=1`)
      .get(campaignId, identity.semanticsRevision, identity.buildId) as
      { semantics_revision: string; build_id: string; backend: string; platform: string; enabled: number; certified_at_ms: number } | undefined;
    return row ? { semanticsRevision: row.semantics_revision, buildId: row.build_id, backend: row.backend, platform: row.platform,
      enabled: true, certifiedAt: isoTime(row.certified_at_ms) } : undefined;
  }

  certifyEvaluator(input: { campaignId: string; semanticsRevision: string; buildId: string; backend: string; platform: string; reason: string; actorAccountId: string }): void {
    const campaignId = requireText(input.campaignId, "campaignId"), semanticsRevision = requireText(input.semanticsRevision, "semanticsRevision");
    const buildId = requireText(input.buildId, "buildId"), backend = requireText(input.backend, "backend"), platform = requireText(input.platform, "platform");
    const reason = requireText(input.reason, "reason"), actor = requireText(input.actorAccountId, "actorAccountId");
    const now = this.#clock(); isoTime(now);
    this.#db.transaction(() => {
      const campaign = this.#db.prepare("SELECT semantics_revision FROM campaigns WHERE campaign_id=?").get(campaignId) as { semantics_revision: string } | undefined;
      if (!campaign) throw new RangeError("campaign does not exist");
      if (campaign.semantics_revision !== semanticsRevision) throw new RangeError("evaluator semantics revision does not match the campaign");
      this.#db.prepare(`INSERT INTO certified_evaluators(campaign_id,semantics_revision,build_id,backend,platform,enabled,certified_by,certified_at_ms,reason)
        VALUES(?,?,?,?,?,1,?,?,?) ON CONFLICT(campaign_id,semantics_revision,build_id) DO UPDATE SET backend=excluded.backend,
        platform=excluded.platform,enabled=1,certified_by=excluded.certified_by,certified_at_ms=excluded.certified_at_ms,reason=excluded.reason`)
        .run(campaignId, semanticsRevision, buildId, backend, platform, actor, now, reason);
      this.#db.prepare(`INSERT INTO certified_evaluator_events(event_id,campaign_id,semantics_revision,build_id,backend,platform,actor_account_id,action,reason,occurred_at_ms)
        VALUES(?,?,?,?,?,?,?,'certified',?,?)`).run(this.#idFactory(), campaignId, semanticsRevision, buildId, backend, platform, actor, reason, now);
    }).immediate();
  }

  revokeEvaluator(input: { campaignId: string; semanticsRevision: string; buildId: string; reason: string; actorAccountId: string }): boolean {
    const now = this.#clock(); isoTime(now);
    return this.#db.transaction(() => {
      const row = this.#db.prepare(`SELECT backend,platform FROM certified_evaluators WHERE campaign_id=? AND semantics_revision=? AND build_id=? AND enabled=1`)
        .get(input.campaignId, input.semanticsRevision, input.buildId) as { backend: string; platform: string } | undefined;
      if (!row) return false;
      this.#db.prepare(`UPDATE certified_evaluators SET enabled=0 WHERE campaign_id=? AND semantics_revision=? AND build_id=?`)
        .run(input.campaignId, input.semanticsRevision, input.buildId);
      this.#db.prepare(`INSERT INTO certified_evaluator_events(event_id,campaign_id,semantics_revision,build_id,backend,platform,actor_account_id,action,reason,occurred_at_ms)
        VALUES(?,?,?,?,?,?,?,'revoked',?,?)`).run(this.#idFactory(), input.campaignId, input.semanticsRevision, input.buildId,
          row.backend, row.platform, input.actorAccountId, input.reason, now);
      return true;
    }).immediate();
  }

  setReadyRangeTarget(input: { campaignId: string; target: number; expectedVersion: number; reason: string; actorAccountId: string }):
    { campaignId: string; target: number; version: number; changedAt: string } {
    const campaignId = requireText(input.campaignId, "campaignId");
    requireText(input.actorAccountId, "actorAccountId");
    const reason = requireText(input.reason, "reason").trim();
    if (!Number.isSafeInteger(input.target) || input.target < 10 || input.target > 10_000)
      throw new RangeError("ready range target must be an integer from 10 through 10000");
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) throw new RangeError("expectedVersion must be a positive integer");
    if (reason.length < 3 || reason.length > 500) throw new TypeError("reason must contain between 3 and 500 characters");
    const now = this.#clock();
    return this.#db.transaction(() => {
      const campaign = this.#db.prepare("SELECT length,ready_range_target,ready_range_target_version FROM campaigns WHERE campaign_id=?")
        .get(campaignId) as { length: number; ready_range_target: number; ready_range_target_version: number } | undefined;
      if (!campaign) throw new RangeError("campaign does not exist");
      if (campaign.length !== 16) throw new RangeError("ready range inventory is available only for length-16 campaigns");
      if (campaign.ready_range_target_version !== input.expectedVersion) throw new RangeError("ready range target changed since it was loaded; refresh and retry");
      const version = campaign.ready_range_target_version + 1;
      this.#db.prepare("UPDATE campaigns SET ready_range_target=?,ready_range_target_version=? WHERE campaign_id=? AND ready_range_target_version=?")
        .run(input.target, version, campaignId, input.expectedVersion);
      this.#db.prepare(`INSERT INTO campaign_inventory_events(event_id,campaign_id,actor_account_id,previous_target,target,version,reason,occurred_at_ms)
        VALUES (?,?,?,?,?,?,?,?)`).run(this.#idFactory(), campaignId, input.actorAccountId, campaign.ready_range_target, input.target, version, reason, now);
      return { campaignId, target: input.target, version, changedAt: isoTime(now) };
    }).immediate();
  }

  readyRangeInventory(campaignIdValue: string) {
    const campaignId = requireText(campaignIdValue, "campaignId");
    const campaign = this.#db.prepare("SELECT length,ready_range_target,ready_range_target_version,next_id FROM campaigns WHERE campaign_id=?").get(campaignId) as
      { length: number; ready_range_target: number; ready_range_target_version: number; next_id: string } | undefined;
    if (!campaign) throw new RangeError("campaign does not exist");
    const readyRows = this.#db.prepare("SELECT start_id,end_id FROM ready_intervals WHERE campaign_id=?").all(campaignId) as
      Array<{ start_id: string; end_id: string }>;
    const readyRanges = readyRows.reduce((sum, row) => sum + (BigInt(row.end_id) - BigInt(row.start_id)) / CANDIDATE_RANGE_SIZE, 0n);
    const reservedScreeningSlots = (this.#db.prepare("SELECT COUNT(*) AS count FROM candidate_screening_claims WHERE campaign_id=?").get(campaignId) as { count: number }).count;
    const oldestClaim = this.#db.prepare("SELECT MIN(claimed_at_ms) AS claimed_at_ms FROM candidate_screening_claims WHERE campaign_id=?")
      .get(campaignId) as { claimed_at_ms: number | null };
    const coverage = this.#db.prepare("SELECT generalized_range_count,generalized_candidate_count FROM campaigns WHERE campaign_id=?").get(campaignId) as
      { generalized_range_count: string; generalized_candidate_count: string };
    const metrics = this.#db.prepare("SELECT status,last_latency_ms,last_screened_at_ms,last_error,attempts,timeouts FROM candidate_screening_metrics WHERE campaign_id=?").get(campaignId) as
      { status: string; last_latency_ms: number | null; last_screened_at_ms: number | null; last_error: string | null; attempts: number; timeouts: number } | undefined;
    const totalReady = readyRanges + BigInt(reservedScreeningSlots);
    const frontierAtEnd = BigInt(campaign.next_id) >= candidateSpaceSize(campaign.length);
    const inventoryStatus = metrics?.status === "degraded" ? "degraded" : totalReady >= BigInt(campaign.ready_range_target) ? "full" :
      reservedScreeningSlots > 0 || !frontierAtEnd ? "filling" : readyRanges > 0n ? "below-target" : "exhausted";
    return { target: campaign.ready_range_target, targetVersion: campaign.ready_range_target_version, readyRanges: readyRanges.toString(), reservedScreeningSlots,
      deficit: (BigInt(campaign.ready_range_target) > totalReady ? BigInt(campaign.ready_range_target) - totalReady : 0n).toString(),
      inventoryStatus, generalizedRanges: coverage.generalized_range_count, generalizedCandidates: coverage.generalized_candidate_count, nextCandidateId: campaign.next_id,
      screening: { status: metrics?.status ?? "starting", lastLatencyMs: metrics?.last_latency_ms ?? null,
        lastScreenedAt: metrics?.last_screened_at_ms === null || metrics?.last_screened_at_ms === undefined ? null : isoTime(metrics.last_screened_at_ms),
        oldestClaimAgeMs: oldestClaim.claimed_at_ms === null ? null : Math.max(0, this.#clock() - oldestClaim.claimed_at_ms),
        lastError: metrics?.last_error ?? null, attempts: metrics?.attempts ?? 0, timeouts: metrics?.timeouts ?? 0 } };
  }

  recoverCandidateScreeningClaims(): number {
    const now = this.#clock();
    return this.#db.transaction(() => {
      const claims = this.#db.prepare("SELECT claim_id,campaign_id,start_id,end_id FROM candidate_screening_claims WHERE lease_expires_at_ms<=?")
        .all(now) as Array<{ claim_id: string; campaign_id: string; start_id: string; end_id: string }>;
      for (const claim of claims) {
        this.#db.prepare(`INSERT OR IGNORE INTO ready_intervals (ready_id,campaign_id,start_id,end_id,generation,created_at_ms)
          VALUES (?,?,?,?,'1',?)`).run(this.#idFactory(), claim.campaign_id, claim.start_id, claim.end_id, now);
        this.#db.prepare("DELETE FROM candidate_screening_claims WHERE claim_id=?").run(claim.claim_id);
      }
      return claims.length;
    }).immediate();
  }

  claimCandidateScreening(campaignIdValue: string, timeoutMs = 20_000): {
    claimId: string; campaignId: string; rangeStart: string; rangeEnd: string; representativeId: string; startedAtMs: number;
    buildId: string; semanticsRevision: string;
  } | undefined {
    const campaignId = requireText(campaignIdValue, "campaignId");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) throw new RangeError("screening timeout must be 100 to 120000 ms");
    const now = this.#clock();
    return this.#db.transaction(() => {
      const expiredClaims = this.#db.prepare("SELECT claim_id,campaign_id,start_id,end_id FROM candidate_screening_claims WHERE lease_expires_at_ms<=?")
        .all(now) as Array<{ claim_id: string; campaign_id: string; start_id: string; end_id: string }>;
      for (const expired of expiredClaims) {
        this.#insertReadyRange(expired.campaign_id, expired.start_id, expired.end_id, now);
        this.#db.prepare("DELETE FROM candidate_screening_claims WHERE claim_id=?").run(expired.claim_id);
      }
      const campaign = this.#db.prepare("SELECT * FROM campaigns WHERE campaign_id=?").get(campaignId) as CampaignRow & { ready_range_target: number } | undefined;
      if (!campaign) throw new RangeError("campaign does not exist");
      if (campaign.length !== 16) return undefined;
      const ready = this.#db.prepare("SELECT start_id,end_id FROM ready_intervals WHERE campaign_id=?").all(campaignId) as Array<{ start_id: string; end_id: string }>;
      const readyCount = ready.reduce((sum, row) => sum + (BigInt(row.end_id) - BigInt(row.start_id)) / CANDIDATE_RANGE_SIZE, 0n);
      const reserved = (this.#db.prepare("SELECT COUNT(*) AS count FROM candidate_screening_claims WHERE campaign_id=?").get(campaignId) as { count: number }).count;
      if (readyCount + BigInt(reserved) >= BigInt(campaign.ready_range_target)) return undefined;
      // The initial policy is one screening evaluator per shared local DB,
      // even when more than one service process is pointed at that database.
      // This is a durable bound rather than a per-process semaphore.
      const globalReservations = (this.#db.prepare("SELECT COUNT(*) AS count FROM candidate_screening_claims").get() as { count: number }).count;
      if (globalReservations >= 1) return undefined;
      const endOfSpace = candidateSpaceSize(16);
      let start = BigInt(campaign.next_id);
      if (start >= endOfSpace) {
        this.#db.prepare("INSERT INTO candidate_screening_metrics(campaign_id,status) VALUES (?,'exhausted') ON CONFLICT(campaign_id) DO UPDATE SET status='exhausted'").run(campaignId);
        return undefined;
      }
      if (start % CANDIDATE_RANGE_SIZE !== 0n) throw new Error("campaign screening cursor is not aligned to a full candidate range");
      // Reuse the checked, broad proof shapes to advance over large trivial regions.
      for (let skipped = 0; skipped < 64 && start < endOfSpace; skipped++) {
        const certificate = generalizeCertifiedSuffixRange(16, start);
        if (!certificate) break;
        this.#insertGeneralizedCoverage(campaignId, campaign, certificate.rangeStart, certificate.rangeEnd, certificate.representativeId,
          certificate.outcome, BigInt(certificate.score), BigInt(certificate.steps), certificate.accessMask, 0, certificate.proofId, now);
        start = certificate.rangeEnd;
        this.#db.prepare("UPDATE campaigns SET next_id=? WHERE campaign_id=?").run(start.toString(), campaignId);
      }
      if (start >= endOfSpace) return undefined;
      const rangeEnd = start + CANDIDATE_RANGE_SIZE;
      const claimId = this.#idFactory();
      this.#db.prepare(`INSERT INTO candidate_screening_claims(claim_id,campaign_id,start_id,end_id,evaluator_build_id,semantics_revision,claimed_at_ms,lease_expires_at_ms)
        VALUES (?,?,?,?,?,?,?,?)`).run(claimId, campaignId, start.toString(), rangeEnd.toString(), campaign.build_id, campaign.semantics_revision, now, now + timeoutMs);
      this.#db.prepare("UPDATE campaigns SET next_id=? WHERE campaign_id=?").run(rangeEnd.toString(), campaignId);
      this.#db.prepare(`INSERT INTO candidate_screening_metrics(campaign_id,status) VALUES (?,'screening')
        ON CONFLICT(campaign_id) DO UPDATE SET status='screening',last_error=NULL`).run(campaignId);
      return { claimId, campaignId, rangeStart: start.toString(), rangeEnd: rangeEnd.toString(), representativeId: start.toString(),
        startedAtMs: now, buildId: campaign.build_id, semanticsRevision: campaign.semantics_revision };
    }).immediate();
  }

  completeCandidateScreening(input: { claimId: string; termination: "halted" | "cycle"; outputCharacters: string; steps: string;
    accessMask: number; outputOperandMask: number; latencyMs: number }): "generalized" | "ready" {
    const now = this.#clock();
    for (const [name, value] of [["accessMask", input.accessMask], ["outputOperandMask", input.outputOperandMask]] as const)
      if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff) throw new RangeError(`${name} must be a uint16`);
    if (!Number.isSafeInteger(input.latencyMs) || input.latencyMs < 0) throw new RangeError("latencyMs must be non-negative");
    const outputCharacters = parseDecimalUint(input.outputCharacters, "outputCharacters", UINT64_EXCLUSIVE_END);
    const steps = parseDecimalUint(input.steps, "steps", UINT64_EXCLUSIVE_END);
    return this.#db.transaction(() => {
      const claim = this.#db.prepare("SELECT * FROM candidate_screening_claims WHERE claim_id=?").get(input.claimId) as
        { claim_id: string; campaign_id: string; start_id: string; end_id: string; lease_expires_at_ms: number;
          evaluator_build_id: string; semantics_revision: string } | undefined;
      if (!claim) throw new RangeError("screening claim is no longer active");
      if (claim.lease_expires_at_ms <= now) throw new RangeError("screening claim expired before finalization");
      const campaign = this.#db.prepare("SELECT campaign_id,build_id,semantics_revision FROM campaigns WHERE campaign_id=?").get(claim.campaign_id) as
        { campaign_id: string; build_id: string; semantics_revision: string };
      if (claim.evaluator_build_id !== campaign.build_id || claim.semantics_revision !== campaign.semantics_revision)
        throw new RangeError("screening result evaluator identity is stale");
      const suffixMask = 0xff80;
      const generalized = (input.accessMask & suffixMask) === 0;
      if (generalized) this.#insertGeneralizedCoverage(claim.campaign_id, campaign, BigInt(claim.start_id), BigInt(claim.end_id), BigInt(claim.start_id),
        input.termination, outputCharacters, steps, input.accessMask, input.outputOperandMask, "wasm-access-trace-suffix-untouched-v1", now);
      else this.#insertReadyRange(claim.campaign_id, claim.start_id, claim.end_id, now);
      this.#db.prepare("DELETE FROM candidate_screening_claims WHERE claim_id=?").run(claim.claim_id);
      this.#db.prepare(`INSERT INTO candidate_screening_metrics(campaign_id,status,last_latency_ms,last_screened_at_ms,last_error,attempts)
        VALUES (?,'ready',?,?,NULL,1) ON CONFLICT(campaign_id) DO UPDATE SET status='ready',last_latency_ms=excluded.last_latency_ms,
        last_screened_at_ms=excluded.last_screened_at_ms,last_error=NULL,attempts=attempts+1`).run(claim.campaign_id, input.latencyMs, now);
      return generalized ? "generalized" : "ready";
    }).immediate();
  }

  failCandidateScreening(claimId: string, reason: string, timedOut = false): boolean {
    const now = this.#clock();
    const safeReason = String(reason).slice(0, 500);
    return this.#db.transaction(() => {
      const claim = this.#db.prepare("SELECT * FROM candidate_screening_claims WHERE claim_id=?").get(claimId) as
        { claim_id: string; campaign_id: string; start_id: string; end_id: string } | undefined;
      if (!claim) return false;
      this.#insertReadyRange(claim.campaign_id, claim.start_id, claim.end_id, now);
      this.#db.prepare("DELETE FROM candidate_screening_claims WHERE claim_id=?").run(claimId);
      this.#db.prepare(`INSERT INTO candidate_screening_metrics(campaign_id,status,last_error,attempts,timeouts)
        VALUES (?,'degraded',?,1,?) ON CONFLICT(campaign_id) DO UPDATE SET status='degraded',last_error=?,attempts=attempts+1,
        timeouts=timeouts+?`).run(claim.campaign_id, safeReason, timedOut ? 1 : 0, safeReason, timedOut ? 1 : 0);
      return true;
    }).immediate();
  }

  generalizedCoveragePage(campaignIdValue: string, options: { limit?: number; cursor?: string } = {}) {
    const campaignId = requireText(campaignIdValue, "campaignId");
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new RangeError("limit must be from 1 through 100");
    let cursor: { screenedAtMs: number; coverageId: string } | undefined;
    if (options.cursor) {
      try {
        const parsed = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8")) as { screenedAtMs?: unknown; coverageId?: unknown };
        if (!Number.isSafeInteger(parsed.screenedAtMs) || typeof parsed.coverageId !== "string") throw new Error();
        cursor = { screenedAtMs: parsed.screenedAtMs as number, coverageId: parsed.coverageId };
      } catch { throw new TypeError("generalized coverage cursor is invalid"); }
    }
    const rows = this.#db.prepare(`SELECT coverage_id,range_start,range_end,representative_id,termination,output_characters,steps,
      access_mask,output_operand_mask,proof_id,evaluator_build_id,semantics_revision,screened_at_ms
      FROM generalized_candidate_coverage WHERE campaign_id=? AND (? IS NULL OR screened_at_ms<? OR (screened_at_ms=? AND coverage_id<?))
      ORDER BY screened_at_ms DESC,coverage_id DESC LIMIT ?`).all(campaignId, cursor?.screenedAtMs ?? null,
        cursor?.screenedAtMs ?? null, cursor?.screenedAtMs ?? null, cursor?.coverageId ?? null, limit + 1) as Array<{
          coverage_id: string; range_start: string; range_end: string; representative_id: string; termination: "halted" | "cycle";
          output_characters: string; steps: string; access_mask: number; output_operand_mask: number; proof_id: string;
          evaluator_build_id: string; semantics_revision: string; screened_at_ms: number;
        }>;
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const items = page.map(row => {
      const score = BigInt(row.output_characters);
      const families = generalizedCandidateFamilies(BigInt(row.range_start), score, BigInt(row.range_end)).map(family => {
        const normalizedFirstId = family.firstCandidateId === null ? null :
          (BigInt(family.firstCandidateId) >> BigInt(4 * (16 - family.effectiveLength))).toString();
        const best = this.#db.prepare("SELECT candidate_id,score FROM verified_bests WHERE semantics_revision=? AND length=?")
          .get(row.semantics_revision, family.effectiveLength) as { candidate_id: string; score: string } | undefined;
        const competitive = normalizedFirstId !== null && row.termination === "halted" && family.winnerEligible &&
          (!best || score > BigInt(best.score) || (score === BigInt(best.score) && BigInt(normalizedFirstId) <= BigInt(best.candidate_id)));
        return { ...family, firstCandidateId: normalizedFirstId, competitive };
      });
      return { coverageId: row.coverage_id, rangeStart: row.range_start, rangeEnd: row.range_end,
        representativeId: row.representative_id, termination: row.termination, outputCharacters: row.output_characters,
        steps: row.steps, accessMask: row.access_mask, outputOperandMask: row.output_operand_mask, proofId: row.proof_id,
        evaluatorBuildId: row.evaluator_build_id, semanticsRevision: row.semantics_revision, screenedAt: isoTime(row.screened_at_ms), families };
    });
    const last = page.at(-1);
    const nextCursor = hasMore && last ? Buffer.from(JSON.stringify({ screenedAtMs: last.screened_at_ms, coverageId: last.coverage_id })).toString("base64url") : null;
    return { items, nextCursor };
  }

  generalizedFamilyCandidates(input: { campaignId: string; coverageId: string; effectiveLength: number; offset?: string; limit?: number }): string[] {
    const row = this.#db.prepare("SELECT range_start,range_end FROM generalized_candidate_coverage WHERE campaign_id=? AND coverage_id=?")
      .get(requireText(input.campaignId, "campaignId"), requireText(input.coverageId, "coverageId")) as { range_start: string; range_end: string } | undefined;
    if (!row) throw new RangeError("generalized coverage does not exist");
    const offsetText = input.offset ?? "0";
    if (!/^(0|[1-9][0-9]*)$/.test(offsetText)) throw new TypeError("offset must be a canonical non-negative integer");
    return pageGeneralizedCandidateFamily({ rangeStart: BigInt(row.range_start), rangeEnd: BigInt(row.range_end),
      effectiveLength: input.effectiveLength, offset: BigInt(offsetText), limit: input.limit ?? 50 })
      .map(id => (id >> BigInt(4 * (16 - input.effectiveLength))).toString());
  }

  #insertReadyRange(campaignId: string, startId: string, endId: string, now: number): void {
    this.#db.prepare(`INSERT OR IGNORE INTO ready_intervals(ready_id,campaign_id,start_id,end_id,generation,created_at_ms)
      VALUES (?,?,?,?,'1',?)`).run(this.#idFactory(), campaignId, startId, endId, now);
  }

  #insertGeneralizedCoverage(campaignId: string, campaign: { build_id: string; semantics_revision: string }, rangeStart: bigint, rangeEnd: bigint,
    representativeId: bigint, termination: "halted" | "cycle", outputCharacters: bigint, steps: bigint, accessMask: number,
    outputOperandMask: number, proofId: string, now: number): void {
    const families = generalizedCandidateFamilies(rangeStart, outputCharacters, rangeEnd);
    const inserted = this.#db.prepare(`INSERT OR IGNORE INTO generalized_candidate_coverage(coverage_id,campaign_id,range_start,range_end,representative_id,
      termination,output_characters,steps,access_mask,output_operand_mask,proof_id,evaluator_build_id,semantics_revision,screened_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(this.#idFactory(), campaignId, rangeStart.toString(), rangeEnd.toString(), representativeId.toString(),
      termination, outputCharacters.toString(), steps.toString(), accessMask, outputOperandMask, proofId, campaign.build_id, campaign.semantics_revision, now);
    if (inserted.changes === 1) {
      const totals = this.#db.prepare("SELECT generalized_range_count,generalized_candidate_count FROM campaigns WHERE campaign_id=?").get(campaignId) as
        { generalized_range_count: string; generalized_candidate_count: string };
      this.#db.prepare("UPDATE campaigns SET generalized_range_count=?,generalized_candidate_count=? WHERE campaign_id=?")
        .run((BigInt(totals.generalized_range_count) + (rangeEnd - rangeStart) / CANDIDATE_RANGE_SIZE).toString(),
          (BigInt(totals.generalized_candidate_count) + rangeEnd - rangeStart).toString(), campaignId);
      if (termination === "halted" && outputCharacters > 0n) {
        for (const family of families) {
          if (!family.winnerEligible || family.firstCandidateId === null) continue;
          const candidateId = (BigInt(family.firstCandidateId) >> BigInt(4 * (16 - family.effectiveLength))).toString();
          this.#recordGeneralizedBest(campaign.semantics_revision, family.effectiveLength, candidateId, outputCharacters, steps, now);
        }
      }
    }
  }

  #recordGeneralizedBest(semanticsRevision: string, length: number, candidateId: string, score: bigint, steps: bigint, now: number): void {
    const existingBest = this.#db.prepare("SELECT candidate_id,score FROM verified_bests WHERE semantics_revision=? AND length=?")
      .get(semanticsRevision, length) as { candidate_id: string; score: string } | undefined;
    if (existingBest && (score < BigInt(existingBest.score) || (score === BigInt(existingBest.score) && BigInt(candidateId) >= BigInt(existingBest.candidate_id)))) return;
    const replayId = this.#idFactory();
    this.#db.prepare(`INSERT INTO replay_jobs(replay_id,semantics_revision,length,candidate_id,claimed_score,state,generation,attempts,
      next_attempt_at_ms,actual_score,termination,steps,created_at_ms,updated_at_ms)
      VALUES (?,?,?,?,?,'replayed',1,0,?,?, 'halted',?,?,?)
      ON CONFLICT(semantics_revision,length,candidate_id,claimed_score) DO UPDATE SET state='replayed',checkpoint=NULL,
        checkpoint_ref_json=NULL,checkpoint_revision=checkpoint_revision+1,execution_lease_token=NULL,
        execution_lease_expires_at_ms=NULL,actual_score=excluded.actual_score,termination='halted',steps=excluded.steps,
        failure_count=0,updated_at_ms=excluded.updated_at_ms`)
      .run(replayId, semanticsRevision, length, candidateId, score.toString(), now, score.toString(), steps.toString(), now, now);
    const replay = this.#db.prepare(`SELECT replay_id FROM replay_jobs WHERE semantics_revision=? AND length=? AND candidate_id=? AND claimed_score=?`)
      .get(semanticsRevision, length, candidateId, score.toString()) as { replay_id: string };
    this.#db.prepare(`INSERT INTO replay_witnesses(replay_id,actual_score,steps,replayed_at_ms) VALUES (?,?,?,?)
      ON CONFLICT(replay_id) DO UPDATE SET actual_score=excluded.actual_score,steps=excluded.steps,replayed_at_ms=excluded.replayed_at_ms`)
      .run(replay.replay_id, score.toString(), steps.toString(), now);
    this.#db.prepare(`INSERT INTO verified_bests(semantics_revision,length,candidate_id,score,replay_id,updated_at_ms) VALUES (?,?,?,?,?,?)
      ON CONFLICT(semantics_revision,length) DO UPDATE SET candidate_id=excluded.candidate_id,score=excluded.score,
        replay_id=excluded.replay_id,updated_at_ms=excluded.updated_at_ms`)
      .run(semanticsRevision, length, candidateId, score.toString(), replay.replay_id, now);
  }

  /** Read campaign-scoped operational counters from durable local SQLite state. */
  campaignOperationalSummary(campaignIdValue: string): {
    observedAt: string; activeLeases: number; expiredLeases: number; pendingIngestion: number;
    pendingValidation: { queued: number; running: number; total: number; oldestCreatedAt: string | null };
  } {
    const campaignId = requireText(campaignIdValue, "campaignId"), now = this.#clock();
    const campaign = this.#db.prepare("SELECT length, semantics_revision FROM campaigns WHERE campaign_id = ?").get(campaignId) as
      { length: number; semantics_revision: string } | undefined;
    if (!campaign) throw new RangeError("campaign does not exist");
    const leases = this.#db.prepare(`SELECT SUM(CASE WHEN j.lease_expires_at_ms > ? THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN j.lease_expires_at_ms <= ? THEN 1 ELSE 0 END) AS expired
      FROM jobs j LEFT JOIN returned_jobs r ON r.job_id = j.job_id
      WHERE j.campaign_id = ? AND j.state = 'leased' AND r.job_id IS NULL`).get(now, now, campaignId) as
      { active: number | null; expired: number | null };
    const ingestion = this.#db.prepare(`SELECT COUNT(*) AS count FROM outbox o
      JOIN submission_receipts receipt ON json_extract(o.payload_json, '$.submissionId') = receipt.submission_id
      JOIN jobs j ON j.job_id = receipt.job_id
      WHERE j.campaign_id = ? AND o.kind = 'ingest-submission' AND o.dispatched_at_ms IS NULL`).get(campaignId) as { count: number };
    const validation = this.#db.prepare(`SELECT
        COUNT(DISTINCT CASE WHEN replay.state = 'queued' THEN replay.replay_id END) AS queued,
        COUNT(DISTINCT CASE WHEN replay.state = 'running' THEN replay.replay_id END) AS running,
        MIN(CASE WHEN replay.state IN ('queued', 'running') THEN replay.created_at_ms END) AS oldest_created_at_ms
      FROM submission_replay_claims claim JOIN submission_receipts receipt ON receipt.submission_id = claim.submission_id
      JOIN jobs j ON j.job_id = receipt.job_id JOIN replay_jobs replay ON replay.replay_id = claim.replay_id
      WHERE j.campaign_id = ? AND replay.semantics_revision = ?`).get(campaignId, campaign.semantics_revision) as
      { queued: number; running: number; oldest_created_at_ms: number | null };
    const queued = validation.queued ?? 0, running = validation.running ?? 0;
    return { observedAt: isoTime(now), activeLeases: leases.active ?? 0, expiredLeases: leases.expired ?? 0,
      pendingIngestion: ingestion.count, pendingValidation: { queued, running, total: queued + running,
        oldestCreatedAt: validation.oldest_created_at_ms === null ? null : isoTime(validation.oldest_created_at_ms) } };
  }

  campaignDispatchState(campaignId: string): { paused: boolean; reason: string | null; changedAt: string | null; changedBy: string | null } | undefined {
    const row = this.#db.prepare(`SELECT dispatch_paused, dispatch_reason, dispatch_changed_at_ms, dispatch_changed_by
      FROM campaigns WHERE campaign_id = ?`).get(campaignId) as Pick<CampaignRow, "dispatch_paused" | "dispatch_reason" | "dispatch_changed_at_ms" | "dispatch_changed_by"> | undefined;
    return row ? { paused: row.dispatch_paused === 1, reason: row.dispatch_reason,
      changedAt: row.dispatch_changed_at_ms === null ? null : isoTime(row.dispatch_changed_at_ms), changedBy: row.dispatch_changed_by } : undefined;
  }

  setCampaignDispatch(input: { campaignId: string; paused: boolean; reason: string; actorAccountId: string }): { campaignId: string; paused: boolean; reason: string | null; changedAt: string; changedBy: string } {
    const campaignId = requireText(input.campaignId, "campaignId"), actorAccountId = requireText(input.actorAccountId, "actorAccountId");
    const reason = requireText(input.reason, "reason").trim();
    if (reason.length < 3 || reason.length > 500) throw new TypeError("reason must contain between 3 and 500 characters");
    const now = this.#clock(), changedAt = isoTime(now);
    return this.#db.transaction(() => {
      const campaign = this.#db.prepare("SELECT campaign_id, dispatch_paused, dispatch_reason, dispatch_changed_at_ms, dispatch_changed_by FROM campaigns WHERE campaign_id = ?").get(campaignId) as
        Pick<CampaignRow, "campaign_id" | "dispatch_paused" | "dispatch_reason" | "dispatch_changed_at_ms" | "dispatch_changed_by"> | undefined;
      if (!campaign) throw new RangeError("campaign does not exist");
      const desired = input.paused ? 1 : 0;
      if (campaign.dispatch_paused !== desired) {
        this.#db.prepare(`UPDATE campaigns SET dispatch_paused = ?, dispatch_reason = ?, dispatch_changed_at_ms = ?, dispatch_changed_by = ? WHERE campaign_id = ?`)
          .run(desired, reason, now, actorAccountId, campaignId);
        this.#db.prepare(`INSERT INTO campaign_admin_events (event_id, campaign_id, actor_account_id, action, reason, occurred_at_ms) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(this.#idFactory(), campaignId, actorAccountId, input.paused ? "paused" : "resumed", reason, now);
      }
      const current = this.#db.prepare("SELECT dispatch_reason, dispatch_changed_at_ms, dispatch_changed_by FROM campaigns WHERE campaign_id = ?").get(campaignId) as
        { dispatch_reason: string | null; dispatch_changed_at_ms: number | null; dispatch_changed_by: string | null };
      return { campaignId, paused: input.paused, reason: input.paused ? current.dispatch_reason : null,
        changedAt: isoTime(current.dispatch_changed_at_ms ?? now), changedBy: current.dispatch_changed_by ?? actorAccountId };
    }).immediate();
  }

  accountCampaignStatus(accountIdValue: string, campaignIdValue: string, options: AccountCampaignStatusOptions = {}): AccountCampaignStatus {
    const accountId = requireText(accountIdValue, "accountId"), campaignId = requireText(campaignIdValue, "campaignId");
    const limit = statusPageLimit(options.limit);
    const cursorKey = `${accountId}:${campaignId}`;
    const afterJobId = options.cursor === undefined ? undefined : decodeAccountCampaignCursor(cursorKey, options.cursor);
    const now = this.#clock();
    this.#db.transaction(() => {
      this.#returnExpiredLeases(now, 128, accountId, campaignId);
      this.#maintainLeaseRequestRecords(now, 128);
    }).immediate();
    const counters = this.#db.prepare(`SELECT
      SUM(CASE WHEN j.state = 'leased' AND r.job_id IS NULL AND j.lease_expires_at_ms > ? THEN 1 ELSE 0 END) AS outstanding_units,
      COALESCE((SELECT submitted_units FROM account_campaign_progress WHERE account_id=? AND campaign_id=?), 0) +
        COALESCE(SUM(CASE WHEN j.state = 'submitted' THEN 1 ELSE 0 END), 0) AS submitted_units
      FROM jobs j LEFT JOIN returned_jobs r ON r.job_id = j.job_id
      WHERE j.account_id = ? AND j.campaign_id = ?`).get(now, accountId, campaignId, accountId, campaignId) as
      { outstanding_units: number | null; submitted_units: number | null };
    const rows = this.#db.prepare(`SELECT j.job_id, j.start_id, j.end_id, j.generation, j.lease_expires_at_ms
      FROM jobs j LEFT JOIN returned_jobs r ON r.job_id = j.job_id
      WHERE j.account_id = ? AND j.campaign_id = ? AND j.state = 'leased' AND r.job_id IS NULL
        AND j.lease_expires_at_ms > ? AND (? IS NULL OR j.job_id > ?)
      ORDER BY j.job_id LIMIT ?`).all(accountId, campaignId, now, afterJobId ?? null, afterJobId ?? null, limit + 1) as
      Array<{ job_id: string; start_id: string; end_id: string; generation: string; lease_expires_at_ms: number }>;
    const hasMore = rows.length > limit, page = rows.slice(0, limit);
    return {
      outstandingLeases: page.map(row => ({ jobId: row.job_id, interval: { startId: row.start_id, endId: row.end_id },
        generation: row.generation, expiresAt: isoTime(row.lease_expires_at_ms) })),
      nextCursor: hasMore ? encodeAccountCampaignCursor(cursorKey, page.at(-1)!.job_id) : null,
      outstandingCandidates: (BigInt(counters.outstanding_units ?? 0) * CANDIDATE_RANGE_SIZE).toString(),
      outstandingUnits: counters.outstanding_units ?? 0,
      submittedCandidates: (BigInt(counters.submitted_units ?? 0) * CANDIDATE_RANGE_SIZE).toString(),
    };
  }

  /** A small account-scoped summary of work received and its range validation outcome. */
  accountContributionSummary(accountIdValue: string, campaignIdValue: string) {
    const accountId = requireText(accountIdValue, "accountId"), campaignId = requireText(campaignIdValue, "campaignId");
    // Counters, not a scan of validation_jobs: compaction deletes settled ranges (Proposal 046).
    const counts = readRangeStatus(this.#db, accountId, campaignId);
    const recentRanges = readRecentRanges(this.#db, accountId, campaignId).flatMap(range => {
      const rangeStart = range.rangeId.slice(campaignId.length + 1).split(":")[0] ?? "";
      if (!range.rangeId.startsWith(`${campaignId}:`) || !/^(0|[1-9][0-9]*)$/.test(rangeStart)) return [];
      return [{ prefix: (BigInt(rangeStart) >> 36n).toString(16).padStart(7, "0"),
        status: range.state === "accepted" ? "validated" as const : range.state === "needs_review" ? "needs-review" as const :
          range.state === "rejected" ? "not-accepted" as const : "checking" as const }];
    });
    return { validatedRanges: counts.validated, awaitingValidationRanges: counts.beingChecked,
      needsReviewRanges: counts.underReview, rejectedRanges: counts.notAccepted, recentRanges };
  }

  sweepExpiredLeases(limit = 32): number {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 1024) throw new RangeError("maintenance page size must be from 1 to 1024");
    const now = this.#clock();
    return this.#db.transaction(() => {
      const returned = this.#returnExpiredLeases(now, limit);
      this.#maintainLeaseRequestRecords(now, limit);
      return returned;
    }).immediate();
  }

  lease(input: LeaseRequest): AssignedInterval | null {
    const outcome = this.leaseOutcome(input);
    return outcome.status === "leased" ? outcome.assignment : null;
  }

  /** Apply the public candidate-range policy outside the HTTP adapter. */
  requestCandidateRanges(input: RequestCandidateRangesInput): LeaseOutcome {
    return this.leaseOutcome({
      ...input,
      requestedCandidates: CANDIDATE_RANGE_SIZE.toString(),
      leaseDurationMs: CANDIDATE_RANGE_LEASE_DURATION_MS,
    });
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
    const accountId = requireText(input.accountId, "accountId");
    const campaignId = requireText(input.campaignId, "campaignId");
    const requestId = requireText(input.requestId, "requestId");
    const requested = parseDecimalUint(input.requestedCandidates, "requestedCandidates", UINT64_EXCLUSIVE_END);
    if (requested === 0n) throw new RangeError("requestedCandidates must be positive");
    if (!Number.isSafeInteger(input.leaseDurationMs) || input.leaseDurationMs <= 0)
      throw new RangeError("leaseDurationMs must be a positive safe integer");
    if (input.maxOutstandingUnits !== undefined &&
        (!Number.isSafeInteger(input.maxOutstandingUnits) || input.maxOutstandingUnits <= 0))
      throw new RangeError("maxOutstandingUnits must be a positive safe integer");
    const maxOutstandingCandidates = input.maxOutstandingCandidates === undefined ? undefined :
      parseDecimalUint(input.maxOutstandingCandidates, "maxOutstandingCandidates", UINT64_EXCLUSIVE_END);
    if (maxOutstandingCandidates === 0n) throw new RangeError("maxOutstandingCandidates must be positive");
    const now = this.#clock();
    isoTime(now);
    const expiresAtMs = now + input.leaseDurationMs;
    isoTime(expiresAtMs);

    try { return this.#db.transaction((): LeaseOutcome => {
      // Requeue expiry independently of request tombstones. A retry of the old
      // ID returns waiting below; a new ID can lease this same range now.
      this.#returnExpiredLeases(now, 32, accountId, campaignId);
      this.#maintainLeaseRequestRecords(now, 32);
      this.#syncCandidateValidationTrust(accountId);
      const prior = this.#db.prepare(`SELECT j.*, r.generation AS request_generation,
        r.lease_token AS request_lease_token, r.lease_expires_at_ms AS request_expires_at_ms
        FROM lease_requests r JOIN jobs j ON j.job_id = r.job_id
        WHERE r.account_id = ? AND r.request_id = ?`).get(accountId, requestId) as JobRow & {
          request_generation: string; request_lease_token: string; request_expires_at_ms: number;
        } | undefined;
      if (prior) {
        if (prior.campaign_id !== campaignId) throw new RangeError("lease request belongs to another campaign");
        if (input.evaluator && (prior.semantics_revision !== input.evaluator.semanticsRevision || prior.build_id !== input.evaluator.buildId))
          throw new RangeError("lease request ID was reused with a different evaluator identity");
        if (prior.state !== "leased" || Number(prior.request_expires_at_ms) <= now ||
            prior.generation !== prior.request_generation ||
            this.#db.prepare("SELECT 1 FROM returned_jobs WHERE job_id = ?").get(prior.job_id)) return { status: "waiting" };
        const assignment = this.#assignment({ ...prior, generation: prior.request_generation,
          lease_token: prior.request_lease_token, lease_expires_at_ms: prior.request_expires_at_ms });
        return { status: "leased", assignment, assignments: [assignment] };
      }
      const tombstone = this.#db.prepare(`SELECT campaign_id, retry_until_ms FROM lease_request_tombstones
        WHERE account_id = ? AND request_id = ?`).get(accountId, requestId) as
        { campaign_id: string; retry_until_ms: number } | undefined;
      if (tombstone && Number(tombstone.retry_until_ms) > now) {
        if (tombstone.campaign_id !== campaignId) throw new RangeError("lease request belongs to another campaign");
        return { status: "waiting" };
      }
      if (tombstone) this.#db.prepare(`DELETE FROM lease_request_tombstones WHERE account_id = ? AND request_id = ?`)
        .run(accountId, requestId);

      const campaign = this.#db.prepare("SELECT * FROM campaigns WHERE campaign_id = ?").get(campaignId) as CampaignRow | undefined;
      if (!campaign) throw new RangeError("campaign does not exist");
      const evaluator = input.evaluator ?? { semanticsRevision: campaign.semantics_revision, buildId: campaign.build_id };
      if (evaluator.semanticsRevision !== campaign.semantics_revision)
        throw new RangeError("evaluator semantics revision does not match the campaign");
      if (input.evaluator && !this.certifiedEvaluator(campaignId, evaluator))
        throw new RangeError("evaluator build is not certified for this campaign");
      if (campaign.dispatch_paused) return { status: "waiting" };
      const fixedRangeSize = CANDIDATE_RANGE_SIZE;
      if (campaign.length !== 16 || requested !== fixedRangeSize)
        throw new RangeError("clients must request exactly one full length-16 candidate range");
      const queuedValidation = this.#db.prepare(`SELECT v.range_id, v.job_id AS validation_job_id, v.role,
          j.start_id, j.end_id FROM validation_jobs v
        JOIN validation_ranges vr ON vr.range_id=v.range_id
        JOIN jobs j ON j.validation_range_id=v.range_id
        WHERE j.campaign_id=? AND v.state='queued' AND vr.state NOT IN ('accepted','rejected')
          AND (v.role='primary' OR NOT EXISTS (SELECT 1 FROM validation_job_history h
            JOIN validation_jobs prior ON prior.job_id=h.job_id WHERE prior.range_id=v.range_id AND h.account_id=?))
        ORDER BY v.rowid LIMIT 1`).get(campaignId, accountId) as {
          range_id: string; validation_job_id: string; role: "primary" | "replay" | "tie_break"; start_id: string; end_id: string;
        } | undefined;
      const ready = queuedValidation ? undefined : this.#db.prepare(`SELECT * FROM ready_intervals WHERE campaign_id = ?
        ORDER BY created_at_ms, ready_id LIMIT 1`).get(campaignId) as {
          ready_id: string; start_id: string; end_id: string; generation: string;
        } | undefined;
      const campaignEnd = candidateSpaceSize(campaign.length);
      let campaignCursor = BigInt(campaign.next_id);
      let intervalStart = queuedValidation ? BigInt(queuedValidation.start_id) : ready ? BigInt(ready.start_id) : campaignCursor;
      if (this.#preparedCandidateRangesOnly && campaign.length === 16 && !queuedValidation && !ready) {
        const screening = this.#db.prepare("SELECT COUNT(*) AS count FROM candidate_screening_claims WHERE campaign_id=?").get(campaignId) as { count: number };
        const active = this.#db.prepare(`SELECT COUNT(*) AS count FROM jobs j LEFT JOIN returned_jobs r ON r.job_id=j.job_id
          WHERE j.campaign_id=? AND j.state='leased' AND r.job_id IS NULL AND j.lease_expires_at_ms>?`).get(campaignId, now) as { count: number };
        const pendingValidation = this.#db.prepare(`SELECT COUNT(*) AS count FROM validation_jobs v JOIN jobs j ON j.validation_range_id=v.range_id
          WHERE j.campaign_id=? AND v.state IN ('queued','running')`).get(campaignId) as { count: number };
        return intervalStart < campaignEnd || screening.count > 0 || active.count > 0 || pendingValidation.count > 0
          ? { status: "waiting" } : { status: "exhausted" };
      }
      while ((!this.#preparedCandidateRangesOnly || campaign.length !== 16) && !queuedValidation && !ready && intervalStart < campaignEnd) {
        const certificate = generalizeCertifiedSuffixRange(campaign.length, intervalStart);
        if (!certificate) break;
        this.#db.prepare("UPDATE campaigns SET next_id = ? WHERE campaign_id = ? AND next_id = ?")
          .run(certificate.rangeEnd.toString(), campaign.campaign_id, campaignCursor.toString());
        campaignCursor = certificate.rangeEnd;
        intervalStart = campaignCursor;
      }
      const intervalEnd = queuedValidation ? BigInt(queuedValidation.end_id) : ready ? BigInt(ready.end_id) : campaignEnd;
      const available = intervalEnd - intervalStart;
      if (available < 0n) throw new Error("ready interval inventory contains an empty or reversed range");
      if (available === 0n) {
        const pendingValidation = this.#db.prepare(`SELECT 1 FROM validation_jobs v JOIN jobs j ON j.validation_range_id=v.range_id
          WHERE j.campaign_id=? AND v.state='queued' LIMIT 1`).get(campaignId);
        return pendingValidation ? { status: "waiting" } : { status: "exhausted" };
      }

      const activeRows = this.#db.prepare(`SELECT j.start_id, j.end_id FROM jobs j
        LEFT JOIN returned_jobs r ON r.job_id = j.job_id
        WHERE j.account_id = ? AND j.state = 'leased' AND r.job_id IS NULL AND j.lease_expires_at_ms > ?`)
        .all(accountId, now) as Array<{ start_id: string; end_id: string }>;
      const unverified = this.#db.prepare(`SELECT COUNT(*) AS count FROM jobs j
        WHERE j.account_id = ? AND j.state = 'submitted'
          AND (NOT EXISTS (SELECT 1 FROM reported_intervals ri WHERE ri.job_id = j.job_id)
            OR EXISTS (SELECT 1 FROM reported_intervals ri JOIN submission_replay_claims src ON src.submission_id = ri.submission_id
              JOIN replay_jobs rj ON rj.replay_id = src.replay_id WHERE ri.job_id = j.job_id AND rj.state IN ('queued', 'running')))`)
        .get(accountId) as { count: number };
      if (activeRows.length >= 10 || unverified.count >= 20 ||
          (input.maxOutstandingUnits !== undefined && activeRows.length >= input.maxOutstandingUnits))
        return { status: "waiting", reason: "reservation-limit" };
      const outstandingCandidates = activeRows.reduce((sum, row) => sum + BigInt(row.end_id) - BigInt(row.start_id), 0n);
      const candidateCapacity = maxOutstandingCandidates === undefined ? UINT64_EXCLUSIVE_END :
        maxOutstandingCandidates - outstandingCandidates;
      if (candidateCapacity < fixedRangeSize) return { status: "waiting", reason: "reservation-limit" };
      const rangeRemaining = candidatePrefixRangeEnd(campaign.length, intervalStart) - intervalStart;
      if (intervalStart % fixedRangeSize !== 0n || rangeRemaining < fixedRangeSize)
        throw new Error("length-16 campaign cursor is not aligned to a complete nine-nibble candidate range");
      if (available < fixedRangeSize) return { status: "waiting", reason: "reservation-limit" };
      // Bound the detail kept for ranges in progress (Proposal 046). Workers wait, as when no work is available.
      if (!queuedValidation && liveRangeCount(this.#db) >= this.#maxRangesInProgress) return { status: "waiting", reason: "reservation-limit" };
      // Past the storage stop limit or low on disk, only work already handed out continues (Proposal 046, Q5).
      if (!queuedValidation && this.storageStatus().leasingStoppedReason) return { status: "waiting", reason: "reservation-limit" };
      const end = intervalStart + fixedRangeSize;
      const validationRangeId = queuedValidation?.range_id ?? `${campaignId}:${intervalStart}:${end}`;
      const validationJobId = queuedValidation?.validation_job_id;
      const validationRole = queuedValidation?.role ?? "primary";
      const job: JobRow = {
        job_id: this.#idFactory(), campaign_id: campaignId, account_id: accountId, length: campaign.length,
        start_id: intervalStart.toString(), end_id: end.toString(),
        generation: ready ? (BigInt(ready.generation) + 1n).toString() : "1",
        lease_token: this.#idFactory(), lease_expires_at_ms: expiresAtMs, state: "leased",
        semantics_revision: evaluator.semanticsRevision, build_id: evaluator.buildId,
        validation_range_id: validationRangeId, validation_job_id: validationJobId ?? undefined, validation_role: validationRole,
      };
      if (!queuedValidation) {
        if (isRangeSettled(this.#db, campaignId, intervalStart, end))
          throw new Error(`candidate range ${validationRangeId} is already settled and must not be issued again`);
        this.#candidateValidation.createRange(validationRangeId, job.job_id);
      }
      this.#candidateValidation.ensureAccountIfMissing(accountId);
      const validationJob = this.#candidateValidation.assign(validationRangeId, validationRole, accountId,
        input.leaseDurationMs, validationJobId ?? job.job_id);
      job.validation_job_id = validationJob.jobId;
      job.generation = String(validationJob.generation);
      this.#db.prepare(`INSERT INTO jobs
        (job_id, campaign_id, account_id, length, start_id, end_id, generation, lease_token,
         lease_expires_at_ms, state, semantics_revision, build_id, validation_range_id, validation_job_id, validation_role)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'leased', ?, ?, ?, ?, ?)`)
        .run(job.job_id, job.campaign_id, job.account_id, job.length, job.start_id, job.end_id, job.generation,
          job.lease_token, job.lease_expires_at_ms, job.semantics_revision, job.build_id, validationRangeId,
          validationJob.jobId, validationRole);
      if (queuedValidation) {
        // The queued role is backed by the original persisted interval.
      } else if (ready) {
        if (end === BigInt(ready.end_id)) this.#db.prepare("DELETE FROM ready_intervals WHERE ready_id = ?").run(ready.ready_id);
        else this.#db.prepare("UPDATE ready_intervals SET start_id = ? WHERE ready_id = ?").run(end.toString(), ready.ready_id);
      } else {
        this.#db.prepare("UPDATE campaigns SET next_id = ? WHERE campaign_id = ? AND next_id = ?")
          .run(end.toString(), campaign.campaign_id, campaignCursor.toString());
      }
      this.#db.prepare(`INSERT INTO lease_requests
        (account_id, request_id, job_id, generation, lease_token, lease_expires_at_ms) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(accountId, requestId, job.job_id, job.generation, job.lease_token, job.lease_expires_at_ms);
      const assignment = this.#assignment(job);
      return { status: "leased", assignment, assignments: [assignment] };
    }).immediate(); } catch (error) {
      if (error instanceof RangeError && (error.message === "account must be distinct for validation roles" ||
          error.message === "account Reliability is below zero")) return { status: "waiting", reason: "reservation-limit" };
      throw error;
    }
  }

  submit(input: SubmitUnitResultInput): SubmissionReceipt {
    return this.#submitReceipt(input);
  }

  receive(command: ReceiptCommand): SubmissionReceipt {
    const { validation: _validation, ...workerResult } = command.result;
    if (command.contentHash !== hashUnitResult(workerResult, command.assignment))
      throw new RangeError("receipt command content digest does not match its canonical result");
    return this.#submitReceipt({
      submissionId: command.submissionId,
      assignment: command.assignment,
      result: workerResult,
      ownerId: command.ownerId,
    });
  }

  #submitReceipt(input: SubmitUnitResultInput & { ownerId?: string }): SubmissionReceipt {
    const accountId = input.accountId ?? input.ownerId;
    const submissionId = requireText(input.submissionId, "submissionId");
    const assignment = parseAssignedInterval(input.assignment);
    const result = parseCanonicalUnitResult(input.result, assignment);
    const contentHash = hashUnitResult(result, assignment);
    const resultJson = JSON.stringify(result);
    const now = this.#clock();
    const receivedAt = isoTime(now);

    return this.#db.transaction((): SubmissionReceipt => {
      const existing = this.#db.prepare("SELECT * FROM submission_receipts WHERE submission_id = ?")
        .get(submissionId) as ReceiptRow | undefined;
      if (existing) {
        if (existing.content_hash !== contentHash || existing.job_id !== assignment.jobId || existing.generation !== assignment.lease.generation) {
          throw new RangeError("submissionId already exists with conflicting content or identity");
        }
        if (accountId) {
          const existingOwner = this.#db.prepare("SELECT account_id AS owner_id FROM jobs WHERE job_id = ?")
            .get(existing.job_id) as { owner_id: string } | undefined;
          if (existingOwner?.owner_id !== accountId) throw new RangeError("receipt belongs to another account");
        }
        return this.#receipt(existing);
      }

      const accepted = this.#db.prepare(`SELECT * FROM accepted_submission_tombstones WHERE submission_id=?`)
        .get(submissionId) as { submission_id:string; job_id:string; generation:string; content_hash:string;
          account_id:string; received_at_ms:number } | undefined;
      if (accepted) {
        if (accepted.content_hash !== contentHash || accepted.job_id !== assignment.jobId ||
            accepted.generation !== assignment.lease.generation) {
          throw new RangeError("submissionId already exists with conflicting content or identity");
        }
        if (accountId && accepted.account_id !== accountId) throw new RangeError("receipt belongs to another account");
        return { submissionId, jobId: accepted.job_id, state: "received", validation: "pending",
          receivedAt: isoTime(accepted.received_at_ms), result };
      }

      // A range compacted after acceptance has no job, receipt or tombstone left. A late
      // retry for it gets the accepted-receipt shape, so clients treat it as uploaded (Proposal 046).
      if (!this.#db.prepare("SELECT 1 FROM jobs WHERE job_id=?").get(assignment.jobId)) {
        const settledCampaign = this.#db.prepare("SELECT semantics_revision, build_id FROM campaigns WHERE campaign_id=?").get(assignment.campaignId) as
          { semantics_revision: string; build_id: string } | undefined;
        const start = BigInt(assignment.interval.startId), end = BigInt(assignment.interval.endId);
        if (settledCampaign && settledCampaign.semantics_revision === assignment.evaluator.semanticsRevision &&
            settledCampaign.build_id === assignment.evaluator.buildId && end - start === CANDIDATE_RANGE_SIZE &&
            !this.#db.prepare("SELECT 1 FROM validation_ranges WHERE range_id=?").get(`${assignment.campaignId}:${start}:${end}`) &&
            isRangeSettled(this.#db, assignment.campaignId, start, end))
          return { submissionId, jobId: assignment.jobId, state: "received", validation: "pending", receivedAt, result, settled: true };
      }

      this.#returnExpiredLeases(now, 32, accountId, assignment.campaignId);

      const job = this.#db.prepare("SELECT * FROM jobs WHERE job_id = ?")
        .get(assignment.jobId) as JobRow | undefined;
      if (!job || job.campaign_id !== assignment.campaignId || (accountId && job.account_id !== accountId) ||
          job.length !== assignment.length || job.start_id !== assignment.interval.startId || job.end_id !== assignment.interval.endId ||
          job.generation !== assignment.lease.generation || job.lease_token !== assignment.lease.token ||
          job.semantics_revision !== assignment.evaluator.semanticsRevision || job.build_id !== assignment.evaluator.buildId) {
        throw new RangeError("assignment is stale or does not match the leased job");
      }
      if (job.validation_job_id) {
        const validationJob = this.#candidateValidation.job(job.validation_job_id);
        if (validationJob.state !== "assigned" || String(validationJob.generation) !== job.generation)
          throw new RangeError("candidate-range validation assignment is no longer active");
      }
      if (job.lease_expires_at_ms <= now) throw new RangeError("assignment lease has expired");
      if (job.state !== "leased") throw new RangeError("job already has a submission receipt");

      const receiptRow: ReceiptRow = {
        submission_id: submissionId,
        job_id: job.job_id,
        generation: job.generation,
        content_hash: contentHash,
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
      this.#archiveLeaseRequest(job.job_id, job.lease_expires_at_ms + LEASE_REQUEST_RETRY_GRACE_MS, now);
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

  hasAcceptedSubmission(submissionIdValue: string): boolean {
    const submissionId = requireText(submissionIdValue, "submissionId");
    return Boolean(this.#db.prepare(`SELECT 1 FROM accepted_submission_tombstones WHERE submission_id=?`).get(submissionId));
  }

  /** Expand one immutable received receipt into a report row and deduplicated replay jobs. */
  ingestOne(submissionIdValue: string): ReportEvidenceStatus {
    const submissionId = requireText(submissionIdValue, "submissionId");
    return this.#db.transaction((): ReportEvidenceStatus => {
      const receipt = this.#db.prepare("SELECT * FROM submission_receipts WHERE submission_id = ?")
        .get(submissionId) as ReceiptRow | undefined;
      if (!receipt) throw new RangeError("submission receipt does not exist");
      // A campaign can move to a newer evaluator while already leased work is
      // still being reported. The job row captures the evaluator assigned to
      // this immutable lease; using the campaign's current evaluator here
      // would reject valid receipts from the earlier assignment.
      const job = this.#db.prepare("SELECT * FROM jobs WHERE job_id = ?")
        .get(receipt.job_id) as JobRow | undefined;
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
      const allWinners = Object.entries(canonical.winnersByLength).flatMap(([length, bucket]) =>
        bucket.winners.map(winner => ({ id: winner.id, length: Number(length), score: bucket.bestScore })));
      const bestScore = allWinners.reduce<string | null>((best, winner) =>
        best === null || BigInt(winner.score) > BigInt(best) ? winner.score : best, null);
      if (existingReport) {
        if (existingReport.submission_id !== submissionId || existingReport.start_id !== assignment.interval.startId ||
            existingReport.end_id !== assignment.interval.endId || existingReport.outcomes_json !== JSON.stringify(canonical.outcomes) ||
            existingReport.best_score !== bestScore || existingReport.winner_count !== allWinners.length) {
          throw new RangeError("reported interval conflicts with the immutable receipt");
        }
      } else {
        this.#db.prepare(`INSERT INTO reported_intervals
          (job_id, submission_id, start_id, end_id, outcomes_json, best_score, winner_count, recorded_at_ms)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(job.job_id, submissionId, assignment.interval.startId, assignment.interval.endId,
            JSON.stringify(canonical.outcomes), bestScore, allWinners.length, recordedAt);
      }

      for (const winner of allWinners) {
        const normalizedCandidateId = (BigInt(winner.id) >> BigInt(4 * (job.length - winner.length))).toString();
        const readyOrder = this.#nextReplayOrder();
        this.#db.prepare(`INSERT OR IGNORE INTO replay_jobs
          (replay_id, semantics_revision, length, candidate_id, claimed_score, state, generation,
           attempts, checkpoint, next_attempt_at_ms, ready_order, created_at_ms, updated_at_ms)
          VALUES (?, ?, ?, ?, ?, 'queued', 0, 0, NULL, ?, ?, ?, ?)`)
          .run(this.#idFactory(), job.semantics_revision, winner.length, normalizedCandidateId, winner.score,
            recordedAt, readyOrder, recordedAt, recordedAt);
        const replay = this.#db.prepare(`SELECT replay_id, state FROM replay_jobs
          WHERE semantics_revision = ? AND length = ? AND candidate_id = ? AND claimed_score = ?`)
          .get(job.semantics_revision, winner.length, normalizedCandidateId, winner.score) as { replay_id: string; state: string };
        this.#db.prepare(`INSERT OR IGNORE INTO submission_replay_claims
          (submission_id, replay_id, candidate_id, claimed_score) VALUES (?, ?, ?, ?)`)
          .run(submissionId, replay.replay_id, winner.id, winner.score);
        // Compaction deletes a finished replay with the range that last claimed it (Proposal 046).
        if (job.validation_range_id) this.#db.prepare("UPDATE replay_jobs SET claim_range_id=? WHERE replay_id=?").run(job.validation_range_id, replay.replay_id);
        // Only a queued replay needs delivery. Dispatched rows are deleted after an
        // hour (Proposal 046), so without this a later claim on a finished replay
        // would add a row nothing dispatches, blocking its range's cleanup.
        if (replay.state === "queued") this.#db.prepare(`INSERT OR IGNORE INTO outbox (outbox_id, kind, payload_json, created_at_ms)
          VALUES (?, 'replay-winner', ?, ?)`)
          .run(`replay:${replay.replay_id}`, JSON.stringify({ replayId: replay.replay_id }), recordedAt);
      }
      this.#db.prepare(`UPDATE outbox SET dispatched_at_ms = ?
        WHERE outbox_id = ? AND kind = 'ingest-submission' AND dispatched_at_ms IS NULL`)
        .run(recordedAt, `ingest:${submissionId}`);
      const evidence = this.#reportEvidence(submissionId);
      if (job.validation_range_id) this.#advanceValidatedRange(job.validation_range_id);
      return evidence;
    }).immediate();
  }

  /** Move submitted range jobs into adjudication only after every claimed winner replay is terminal. */
  #advanceValidatedRange(rangeId: string): void {
    const candidates = this.#db.prepare(`SELECT v.job_id AS validation_job_id, v.generation AS validation_generation,
        v.state AS validation_state, j.*, r.received_at_ms, r.result_json, r.submission_id, i.submission_id AS reported_submission
      FROM validation_jobs v JOIN jobs j ON j.validation_job_id=v.job_id
      LEFT JOIN submission_receipts r ON r.job_id=j.job_id
      LEFT JOIN reported_intervals i ON i.job_id=j.job_id
      WHERE v.range_id=? AND v.state='assigned' AND j.state='submitted'`)
      .all(rangeId) as Array<JobRow & { validation_job_id: string; validation_generation: number; validation_state: string;
        received_at_ms: number | null; result_json: string | null; submission_id: string | null; reported_submission: string | null }>;
    for (const row of candidates) {
      if (!row.result_json || !row.submission_id || row.reported_submission !== row.submission_id) continue;
      const pending = this.#db.prepare(`SELECT 1 FROM submission_replay_claims c JOIN replay_jobs r ON r.replay_id=c.replay_id
        WHERE c.submission_id=? AND r.state IN ('queued','running') LIMIT 1`).get(row.submission_id);
      if (pending) continue;
      const rejected = this.#db.prepare(`SELECT 1 FROM submission_replay_claims c JOIN replay_jobs r ON r.replay_id=c.replay_id
        WHERE c.submission_id=? AND r.state='rejected' LIMIT 1`).get(row.submission_id);
      const assignment = this.#assignment(row);
      const result = JSON.parse(row.result_json) as CanonicalUnitResult;
      const { validation: _validation, ...workerResult } = result;
      const finding = canonicalRangeFindingBytes(workerResult, assignment);
      this.#candidateValidation.submitValidation(row.validation_job_id, row.validation_generation, finding,
        rejected === undefined, row.received_at_ms ?? undefined);
    }
    this.#commitAcceptedRangeIfReady(rangeId);
  }

  #advanceRangesForReplay(replayId: string): void {
    const ranges = this.#db.prepare(`SELECT DISTINCT j.validation_range_id FROM submission_replay_claims c
      JOIN submission_receipts r ON r.submission_id=c.submission_id JOIN jobs j ON j.job_id=r.job_id
      WHERE c.replay_id=? AND j.validation_range_id IS NOT NULL`).all(replayId) as Array<{validation_range_id:string}>;
    for (const row of ranges) this.#advanceValidatedRange(row.validation_range_id);
  }

  /** Credit, retained product projection, and operational cleanup share the outer SQLite transaction. */
  #commitAcceptedRangeIfReady(rangeId: string): void {
    const range = this.#candidateValidation.range(rangeId);
    if (range.state !== "accepted") return;
    if (!this.#db.prepare("SELECT 1 FROM jobs WHERE validation_range_id=? LIMIT 1").get(rangeId)) return;
    const currentJobs = this.#candidateValidation.jobs(rangeId).filter(job => job.cycle === range.cycle);
    if (currentJobs.some(job => ["queued", "assigned", "submitted"].includes(job.state))) return;
    const selected = currentJobs.filter(job => job.state === "accepted");
    if (selected.length === 0) return;
    const accepted = selected.filter(job => job.credited);
    const operationalFor = (job: (typeof selected)[number]) => {
      const row = this.#db.prepare(`SELECT j.* FROM jobs j JOIN submission_receipts r ON r.job_id=j.job_id
        JOIN reported_intervals i ON i.job_id=j.job_id WHERE j.validation_job_id=? AND j.state='submitted'
        ORDER BY CAST(j.generation AS INTEGER) DESC LIMIT 1`).get(job.jobId) as JobRow | undefined;
      if (!row) throw new RangeError(`accepted validation job ${job.jobId} has no ingested operational receipt`);
      return { validation: job, operational: row };
    };
    const acceptedOperational = accepted.map(operationalFor);
    const source = operationalFor(accepted[0] ?? selected[0]!);
    const first = acceptedOperational[0] ?? source;
    const resultRow = this.#db.prepare("SELECT result_json FROM submission_receipts WHERE job_id=?").get(source.operational.job_id) as {result_json:string};
    const stored = JSON.parse(resultRow.result_json) as CanonicalUnitResult;
    const programs: AcceptedLeaderboardProgram[] = [];
    const unlistedTies: Array<{ programLength: number; outputLength: string; count: number }> = [];
    for (const [lengthText, bucket] of Object.entries(stored.winnersByLength)) {
      const programLength = Number(lengthText);
      if (bucket.tiedPrograms !== undefined) unlistedTies.push({ programLength, outputLength: bucket.bestScore,
        count: Number(bucket.tiedPrograms) - bucket.winners.length });
      for (const winner of bucket.winners) {
        const candidateId = winner.id;
        programs.push({ programLength, outputLength: bucket.bestScore, candidateId,
          candidateRange: { startId: first.operational.start_id, endId: first.operational.end_id },
          contributors: acceptedOperational.map(({ validation }) => ({ accountId: validation.accountId,
            role: validation.role === "tie_break" ? "tie-break" as const : validation.role,
            assuranceLabel: validation.trusted ? "trusted" as const : "untrusted" as const })) });
      }
    }
    const cleanupJobIds = this.#db.prepare("SELECT job_id FROM jobs WHERE validation_range_id=? ORDER BY job_id")
      .all(rangeId).map((row: any) => row.job_id as string);
    const acceptedJobIds = acceptedOperational.map(({ operational }) => operational.job_id);
    const campaignId = source.operational.campaign_id;
    const semanticsRevision = source.operational.semantics_revision;
    this.#leaderboardProducts.commitAcceptedRange({
      decisionId: `${rangeId}:cycle:${range.cycle}`,
      campaignId,
      semanticsRevision,
      acceptedJobIds,
      cleanupJobIds,
      programs,
      unlistedTies,
      committedAtMs: this.#clock(),
    });
    this.#candidateValidation.markIngestionComplete(rangeId);
    this.#candidateValidation.cleanupEligible();
  }

  reportEvidence(submissionId: string): ReportEvidenceStatus {
    return this.#reportEvidence(requireText(submissionId, "submissionId"));
  }

  listAccountCampaignEvidence(accountIdValue: string, campaignIdValue: string, options: AccountCampaignListOptions = {}): AccountCampaignEvidencePage {
    const accountId = requireText(accountIdValue, "accountId"), campaignId = requireText(campaignIdValue, "campaignId");
    const scope = `${accountId}:${campaignId}`, limit = accountCampaignListLimit(options.limit);
    const after = decodeAccountCampaignListCursor(scope, "evidence", options.cursor);
    const rows = this.#accountCampaignReceiptRefs(accountId, campaignId, limit + 1, after);
    const hasMore = rows.length > limit, page = rows.slice(0, limit), last = page.at(-1);
    return { items: page.map(row => this.#evidenceSummary(row.submission_id)),
      nextCursor: hasMore && last ? encodeAccountCampaignListCursor(scope, "evidence", last.received_at_ms, last.submission_id) : null };
  }

  #evidenceSummary(submissionId: string): AccountCampaignEvidenceSummary {
    const report = this.#db.prepare("SELECT winner_count FROM reported_intervals WHERE submission_id = ?")
      .get(submissionId) as { winner_count: number } | undefined;
    return { submissionId, intervalReported: report !== undefined, assurance: "unselected", winnerCount: report?.winner_count ?? 0 };
  }

  #reportEvidence(submissionId: string): ReportEvidenceStatus {
    const report = this.#db.prepare(`SELECT winner_count FROM reported_intervals WHERE submission_id = ?`).get(submissionId) as { winner_count: number } | undefined;
    const winners = this.#evidenceWinnerPage(submissionId, { limit: 100 });
    return { submissionId, intervalReported: report !== undefined, assurance: "unselected", winnerCount: report?.winner_count ?? 0,
      winners: winners.items, winnersNextCursor: winners.nextCursor };
  }

  listEvidenceWinners(accountIdValue: string, campaignIdValue: string, submissionIdValue: string, options: AccountCampaignListOptions = {}): EvidenceWinnerPage {
    const owner = this.#db.prepare(`SELECT 1 FROM submission_receipts r JOIN jobs j ON j.job_id = r.job_id
      JOIN reported_intervals i ON i.submission_id = r.submission_id
      WHERE j.account_id = ? AND j.campaign_id = ? AND r.submission_id = ?`)
      .get(requireText(accountIdValue, "accountId"), requireText(campaignIdValue, "campaignId"), requireText(submissionIdValue, "submissionId"));
    if (!owner) throw new RangeError("submission evidence does not exist for this account/campaign");
    return this.#evidenceWinnerPage(submissionIdValue, options);
  }

  #evidenceWinnerPage(submissionId: string, options: AccountCampaignListOptions): EvidenceWinnerPage {
    const limit = accountCampaignListLimit(options.limit), after = decodeEvidenceWinnersCursor(submissionId, options.cursor);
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

  listAccountCampaignReceipts(accountIdValue: string, campaignIdValue: string, options: AccountCampaignListOptions = {}): AccountCampaignReceiptPage {
    const accountId = requireText(accountIdValue, "accountId"), campaignId = requireText(campaignIdValue, "campaignId");
    const scope = `${accountId}:${campaignId}`, limit = accountCampaignListLimit(options.limit);
    const after = decodeAccountCampaignListCursor(scope, "receipts", options.cursor);
    const rows = this.#db.prepare(`SELECT r.* FROM submission_receipts r JOIN jobs j ON j.job_id = r.job_id
      WHERE j.account_id = ? AND j.campaign_id = ? AND (? IS NULL OR r.received_at_ms > ? OR (r.received_at_ms = ? AND r.submission_id > ?))
      ORDER BY r.received_at_ms, r.submission_id LIMIT ?`)
      .all(accountId, campaignId, after?.receivedAtMs ?? null, after?.receivedAtMs ?? null, after?.receivedAtMs ?? null,
        after?.submissionId ?? null, limit + 1) as ReceiptRow[];
    const hasMore = rows.length > limit, page = rows.slice(0, limit), last = page.at(-1);
    return { items: page.map(row => this.#receipt(row)),
      nextCursor: hasMore && last ? encodeAccountCampaignListCursor(scope, "receipts", last.received_at_ms, last.submission_id) : null };
  }

  #accountCampaignReceiptRefs(accountId: string, campaignId: string, limit: number,
    after?: { receivedAtMs: number; submissionId: string }): Array<{ submission_id: string; received_at_ms: number }> {
    return this.#db.prepare(`SELECT r.submission_id, r.received_at_ms FROM submission_receipts r JOIN jobs j ON j.job_id = r.job_id
      WHERE j.account_id = ? AND j.campaign_id = ? AND (? IS NULL OR r.received_at_ms > ? OR (r.received_at_ms = ? AND r.submission_id > ?))
      ORDER BY r.received_at_ms, r.submission_id LIMIT ?`)
      .all(accountId, campaignId, after?.receivedAtMs ?? null, after?.receivedAtMs ?? null, after?.receivedAtMs ?? null,
        after?.submissionId ?? null, limit) as Array<{ submission_id: string; received_at_ms: number }>;
  }

  pendingAccountCampaignIngestionCount(accountId: string, campaignId: string): number {
    const row = this.#db.prepare(`SELECT COUNT(*) AS count FROM outbox o
      JOIN submission_receipts r ON json_extract(o.payload_json, '$.submissionId') = r.submission_id
      JOIN jobs j ON j.job_id = r.job_id
      WHERE j.account_id = ? AND j.campaign_id = ? AND o.kind = 'ingest-submission' AND o.dispatched_at_ms IS NULL`)
      .get(requireText(accountId, "accountId"), requireText(campaignId, "campaignId")) as { count: number };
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
        this.#advanceRangesForReplay(work.replayId);
        return "replayed";
      }
      this.#advanceRangesForReplay(work.replayId);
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

  #returnJob(job: JobRow, now: number): void {
    if (job.validation_job_id) this.#candidateValidation.expire(job.validation_job_id, Number(job.generation));
    const generation = BigInt(job.generation) + 1n;
    if (generation > UINT64_MAX) throw new RangeError("lease generation exhausted uint64 space");
    const changed = this.#db.prepare(`UPDATE jobs SET generation = ?, lease_token = ?, lease_expires_at_ms = ?
      WHERE job_id = ? AND generation = ? AND state = 'leased'
        AND NOT EXISTS (SELECT 1 FROM returned_jobs WHERE job_id = jobs.job_id)`)
      .run(generation.toString(), this.#idFactory(), now, job.job_id, job.generation).changes;
    if (changed !== 1) return;
    this.#db.prepare("INSERT INTO returned_jobs (job_id, returned_at_ms, reason) VALUES (?, ?, 'expired')")
      .run(job.job_id, now);
    this.#archiveLeaseRequest(job.job_id, job.lease_expires_at_ms + LEASE_REQUEST_RETRY_GRACE_MS, now);
    if (!job.validation_range_id) this.#db.prepare(`INSERT INTO ready_intervals
      (ready_id, campaign_id, start_id, end_id, generation, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(this.#idFactory(), job.campaign_id, job.start_id, job.end_id, generation.toString(), now);
  }

  #archiveLeaseRequest(jobId: string, retryUntilMs: number, now: number): void {
    const rows = this.#db.prepare(`SELECT r.account_id, r.request_id, j.campaign_id FROM lease_requests r
      JOIN jobs j ON j.job_id = r.job_id WHERE r.job_id = ?`).all(jobId) as
      Array<{ account_id: string; request_id: string; campaign_id: string }>;
    for (const row of rows) {
      if (retryUntilMs > now) {
        this.#db.prepare(`INSERT INTO lease_request_tombstones (account_id, request_id, campaign_id, retry_until_ms)
          VALUES (?, ?, ?, ?) ON CONFLICT(account_id, request_id) DO UPDATE SET
          campaign_id = excluded.campaign_id, retry_until_ms = MAX(lease_request_tombstones.retry_until_ms, excluded.retry_until_ms)`)
          .run(row.account_id, row.request_id, row.campaign_id, retryUntilMs);
      }
      this.#db.prepare("DELETE FROM lease_requests WHERE lease_requests.account_id = ? AND lease_requests.request_id = ?")
        .run(row.account_id, row.request_id);
    }
  }

  /** Replace terminal request payloads with compact 24-hour tombstones, then prune expired tombstones in a bounded page. */
  #maintainLeaseRequestRecords(now: number, limit: number): void {
    const rows = this.#db.prepare(`SELECT r.account_id, r.request_id, j.campaign_id, j.lease_expires_at_ms
      FROM lease_requests r JOIN jobs j ON j.job_id = r.job_id
      LEFT JOIN returned_jobs returned ON returned.job_id = j.job_id
      WHERE j.state = 'submitted' OR returned.job_id IS NOT NULL OR j.lease_expires_at_ms <= ?
      ORDER BY j.lease_expires_at_ms, r.account_id, r.request_id LIMIT ?`).all(now, limit) as
      Array<{ account_id: string; request_id: string; campaign_id: string; lease_expires_at_ms: number }>;
    for (const row of rows) {
      const retryUntilMs = Number(row.lease_expires_at_ms) + LEASE_REQUEST_RETRY_GRACE_MS;
      if (retryUntilMs > now) {
        this.#db.prepare(`INSERT INTO lease_request_tombstones (account_id, request_id, campaign_id, retry_until_ms)
          VALUES (?, ?, ?, ?) ON CONFLICT(account_id, request_id) DO UPDATE SET
          campaign_id = excluded.campaign_id, retry_until_ms = MAX(lease_request_tombstones.retry_until_ms, excluded.retry_until_ms)`)
          .run(row.account_id, row.request_id, row.campaign_id, retryUntilMs);
      }
      this.#db.prepare("DELETE FROM lease_requests WHERE account_id = ? AND request_id = ?")
        .run(row.account_id, row.request_id);
    }
    this.#db.prepare(`DELETE FROM lease_request_tombstones WHERE rowid IN (
      SELECT rowid FROM lease_request_tombstones WHERE retry_until_ms <= ?
      ORDER BY retry_until_ms, account_id, request_id LIMIT ?)`)
      .run(now, limit);
  }

  #returnExpiredLeases(now: number, limit = 32, accountId?: string, campaignId?: string): number {
    const filters = ["j.state = 'leased'", "r.job_id IS NULL", "j.lease_expires_at_ms <= ?"];
    const params: Array<string | number> = [now];
    if (accountId !== undefined) { filters.push("j.account_id = ?"); params.push(accountId); }
    if (campaignId !== undefined) { filters.push("j.campaign_id = ?"); params.push(campaignId); }
    params.push(limit);
    const rows = this.#db.prepare(`SELECT j.* FROM jobs j LEFT JOIN returned_jobs r ON r.job_id = j.job_id
      WHERE ${filters.join(" AND ")} ORDER BY j.lease_expires_at_ms, j.job_id LIMIT ?`).all(...params) as JobRow[];
    for (const job of rows) this.#returnJob(job, now);
    return rows.length;
  }

  #assignment(job: JobRow): AssignedInterval {
    const assigned = {
      protocolVersion: 3,
      kind: "assigned-interval",
      jobId: job.job_id,
      campaignId: job.campaign_id,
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
      state: "received",
      validation: "pending",
      receivedAt,
      result: JSON.parse(row.result_json) as CanonicalUnitResult,
    };
  }
}
