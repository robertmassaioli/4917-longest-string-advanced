import { createHash } from "node:crypto";
import { PERSONAL_BESTS_DDL, backfillPersonalBests, recordPersonalBest } from "./personal-bests.ts";
import Database from "better-sqlite3";

export type LeaderboardContributor = {
  accountId: string;
  role: "primary" | "replay" | "tie-break";
  assuranceLabel: "trusted" | "untrusted";
};

export type AcceptedLeaderboardProgram = {
  programLength: number;
  outputLength: string;
  candidateId: string;
  candidateRange: { startId: string; endId: string };
  contributors: LeaderboardContributor[];
};

/**
 * Product data that survives deleting operational jobs. Callers must provide
 * a terminal, accepted range decision and the complete set of required jobs.
 * This store independently checks that receipts, ingestion, and winner replays
 * have all reached terminal states before it projects data and deletes jobs.
 */
/** At most this many tied programs are kept per score; the rest are only counted (Proposal 046, Q4). */
export const LEADERBOARD_TIE_CAP = 1_000;

export class SqliteLeaderboardProductStore {
  readonly #db: Database.Database;
  readonly #ownsDatabase: boolean;

  constructor(pathOrDatabase: string | Database.Database) {
    this.#ownsDatabase = typeof pathOrDatabase === "string";
    this.#db = typeof pathOrDatabase === "string" ? new Database(pathOrDatabase) : pathOrDatabase;
    this.#db.pragma("busy_timeout = 5000");
    this.#db.pragma("foreign_keys = ON");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS leaderboard_score_batches (
        campaign_id TEXT NOT NULL,
        semantics_revision TEXT NOT NULL,
        program_length INTEGER NOT NULL CHECK (program_length BETWEEN 1 AND 16),
        output_length TEXT NOT NULL,
        PRIMARY KEY (campaign_id, semantics_revision, program_length, output_length)
      );
      CREATE TABLE IF NOT EXISTS leaderboard_programs (
        campaign_id TEXT NOT NULL,
        semantics_revision TEXT NOT NULL,
        program_length INTEGER NOT NULL,
        output_length TEXT NOT NULL,
        candidate_id TEXT NOT NULL,
        start_id TEXT NOT NULL,
        end_id TEXT NOT NULL,
        PRIMARY KEY (campaign_id, semantics_revision, program_length, candidate_id),
        FOREIGN KEY (campaign_id, semantics_revision, program_length, output_length)
          REFERENCES leaderboard_score_batches(campaign_id, semantics_revision, program_length, output_length)
          ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS leaderboard_program_contributors (
        campaign_id TEXT NOT NULL,
        semantics_revision TEXT NOT NULL,
        program_length INTEGER NOT NULL,
        candidate_id TEXT NOT NULL,
        contributor_account_id TEXT NOT NULL,
        contribution_role TEXT NOT NULL CHECK (contribution_role IN ('primary', 'replay', 'tie-break')),
        assurance_label TEXT NOT NULL CHECK (assurance_label IN ('trusted', 'untrusted')),
        PRIMARY KEY (campaign_id, semantics_revision, program_length, candidate_id, contributor_account_id),
        FOREIGN KEY (campaign_id, semantics_revision, program_length, candidate_id)
          REFERENCES leaderboard_programs(campaign_id, semantics_revision, program_length, candidate_id)
          ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS accepted_product_decisions (
        decision_id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL,
        semantics_revision TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        committed_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS account_campaign_progress (
        account_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        submitted_units INTEGER NOT NULL DEFAULT 0 CHECK (submitted_units >= 0),
        PRIMARY KEY (account_id, campaign_id)
      );
      CREATE INDEX IF NOT EXISTS leaderboard_programs_by_score
        ON leaderboard_programs(campaign_id, semantics_revision, program_length, output_length);
      CREATE INDEX IF NOT EXISTS leaderboard_contributors_by_account
        ON leaderboard_program_contributors(contributor_account_id, campaign_id, semantics_revision, program_length);
    `);
    this.#db.exec(PERSONAL_BESTS_DDL);
    backfillPersonalBests(this.#db);
    // Every distinct program found at a score, including those beyond the tie cap (Proposal 046).
    const batchColumns = this.#db.prepare("PRAGMA table_info(leaderboard_score_batches)").all() as Array<{ name: string }>;
    if (!batchColumns.some(column => column.name === "tied_programs")) {
      this.#db.exec(`ALTER TABLE leaderboard_score_batches ADD COLUMN tied_programs INTEGER NOT NULL DEFAULT 0;
        UPDATE leaderboard_score_batches SET tied_programs=(SELECT COUNT(*) FROM leaderboard_programs p
          WHERE p.campaign_id=leaderboard_score_batches.campaign_id AND p.semantics_revision=leaderboard_score_batches.semantics_revision
            AND p.program_length=leaderboard_score_batches.program_length AND p.output_length=leaderboard_score_batches.output_length);`)
    }
  }

  close(): void { if (this.#ownsDatabase) this.#db.close(); }

  /**
   * Atomically retain accepted program/contributor data and remove its
   * operational job graph. Retry with the same decision ID and payload is a
   * no-op; reusing that ID for different content is rejected.
   */
  commitAcceptedRange(input: {
    decisionId: string;
    campaignId: string;
    semanticsRevision: string;
    acceptedJobIds: string[];
    /** All operational attempts for this range, including expired and rejected attempts. */
    cleanupJobIds?: string[];
    programs: AcceptedLeaderboardProgram[];
    /** Tied programs that the result counted but did not list. */
    unlistedTies?: Array<{ programLength: number; outputLength: string; count: number }>;
    committedAtMs: number;
  }): "committed" | "already-committed" {
    validateInput(input);
    const payloadHash = hashPayload(input);
    return this.#db.transaction(() => {
      const existing = this.#db.prepare(`SELECT payload_hash FROM accepted_product_decisions WHERE decision_id=?`)
        .get(input.decisionId) as { payload_hash: string } | undefined;
      if (existing) {
        if (existing.payload_hash !== payloadHash) throw new RangeError("decision ID was already committed with different product data");
        return "already-committed" as const;
      }

      const cleanupJobIds = input.cleanupJobIds ?? input.acceptedJobIds;
      if (input.acceptedJobIds.some(id => !cleanupJobIds.includes(id))) throw new RangeError("cleanupJobIds must include every accepted job");
      this.#assertCleanupEligible({ ...input, cleanupJobIds });
      const insertBatch = this.#db.prepare(`INSERT OR IGNORE INTO leaderboard_score_batches
        (campaign_id, semantics_revision, program_length, output_length) VALUES (?, ?, ?, ?)`);
      const insertProgram = this.#db.prepare(`INSERT INTO leaderboard_programs
        (campaign_id, semantics_revision, program_length, output_length, candidate_id, start_id, end_id)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(campaign_id, semantics_revision, program_length, candidate_id) DO NOTHING`);
      const insertContributor = this.#db.prepare(`INSERT INTO leaderboard_program_contributors
        (campaign_id, semantics_revision, program_length, candidate_id, contributor_account_id, contribution_role, assurance_label)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(campaign_id, semantics_revision, program_length, candidate_id, contributor_account_id)
        DO UPDATE SET contribution_role=excluded.contribution_role, assurance_label=excluded.assurance_label`);
    if (input.acceptedJobIds.length === 0 && input.programs.some(program => program.contributors.length > 0))
      throw new RangeError("product data without a credited accepted job cannot attribute contributors");
    const keptAtScore = this.#db.prepare(`SELECT COUNT(*) AS count FROM leaderboard_programs
      WHERE campaign_id=? AND semantics_revision=? AND program_length=? AND output_length=?`);
    const countTie = this.#db.prepare(`UPDATE leaderboard_score_batches SET tied_programs=tied_programs+?
      WHERE campaign_id=? AND semantics_revision=? AND program_length=? AND output_length=?`);
    for (const program of input.programs) {
        insertBatch.run(input.campaignId, input.semanticsRevision, program.programLength, program.outputLength);
        const existingProgram = this.#db.prepare(`SELECT output_length, start_id, end_id FROM leaderboard_programs
          WHERE campaign_id=? AND semantics_revision=? AND program_length=? AND candidate_id=?`).get(input.campaignId,
            input.semanticsRevision, program.programLength, program.candidateId) as
            {output_length:string;start_id:string;end_id:string} | undefined;
        if (existingProgram && (existingProgram.output_length !== program.outputLength || existingProgram.start_id !== program.candidateRange.startId ||
            existingProgram.end_id !== program.candidateRange.endId)) {
          throw new RangeError("retained candidate conflicts with existing product data under the same evaluator semantics");
        }
        let stored = !!existingProgram;
        if (!existingProgram) {
          // A candidate lies in one range and a range commits once, so a program not
          // stored yet is a new find. It is counted even when the tie cap leaves it out,
          // and the earliest finds are the ones kept (Proposal 046).
          countTie.run(1, input.campaignId, input.semanticsRevision, program.programLength, program.outputLength);
          const kept = (keptAtScore.get(input.campaignId, input.semanticsRevision, program.programLength, program.outputLength) as { count: number }).count;
          if (kept < LEADERBOARD_TIE_CAP) {
            insertProgram.run(input.campaignId, input.semanticsRevision, program.programLength, program.outputLength,
              program.candidateId, program.candidateRange.startId, program.candidateRange.endId);
            stored = true;
          }
        }
        if (stored) for (const contributor of program.contributors) insertContributor.run(input.campaignId, input.semanticsRevision,
          program.programLength, program.candidateId, contributor.accountId, contributor.role, contributor.assuranceLabel);
        // Profiles read bests from here, so they survive score pruning and the tie cap (Proposal 046).
        const contributors = new Set(program.contributors.map(contributor => contributor.accountId));
        for (const accountId of contributors) recordPersonalBest(this.#db, { accountId, campaignId: input.campaignId,
          semanticsRevision: input.semanticsRevision, programLength: program.programLength, outputLength: program.outputLength,
          candidateId: program.candidateId, startId: program.candidateRange.startId, endId: program.candidateRange.endId,
          contributors: contributors.size, foundAtMs: input.committedAtMs });
      }
      // Its listed programs, added above, have already created the score's row.
      for (const ties of input.unlistedTies ?? [])
        countTie.run(ties.count, input.campaignId, input.semanticsRevision, ties.programLength, ties.outputLength);
      this.#pruneBatches(input.campaignId, input.semanticsRevision);
      this.#db.prepare(`INSERT INTO accepted_product_decisions
        (decision_id, campaign_id, semantics_revision, payload_hash, committed_at_ms) VALUES (?, ?, ?, ?, ?)`)
        .run(input.decisionId, input.campaignId, input.semanticsRevision, payloadHash, input.committedAtMs);
      this.#deleteAcceptedOperationalJobs(input.acceptedJobIds, cleanupJobIds);
      return "committed" as const;
    }).immediate();
  }

  #assertCleanupEligible(input: { campaignId: string; semanticsRevision: string; acceptedJobIds: string[]; cleanupJobIds: string[] }): void {
    for (const jobId of input.cleanupJobIds) {
      const job = this.#db.prepare(`SELECT j.job_id, j.campaign_id, c.semantics_revision, j.state,
          r.submission_id
        FROM jobs j JOIN campaigns c ON c.campaign_id=j.campaign_id
        LEFT JOIN submission_receipts r ON r.job_id=j.job_id
        WHERE j.job_id=?`).get(jobId) as
        { job_id: string; campaign_id: string; semantics_revision: string; state: string; submission_id: string | null } | undefined;
      if (!job || job.campaign_id !== input.campaignId || job.semantics_revision !== input.semanticsRevision) {
        throw new RangeError(`job ${jobId} is not in the accepted campaign/evaluator partition`);
      }
      if (input.acceptedJobIds.includes(jobId) && (job.state !== "submitted" || !job.submission_id ||
          !this.#db.prepare("SELECT 1 FROM reported_intervals WHERE job_id=?").get(jobId)))
        throw new RangeError(`accepted job ${jobId} lacks a submitted and ingested receipt`);
      if (!input.acceptedJobIds.includes(jobId) && job.state === "leased" && !this.#db.prepare("SELECT 1 FROM returned_jobs WHERE job_id=?").get(jobId)) {
        const hasValidationJobs = this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='validation_jobs'").get();
        const validation = hasValidationJobs ? this.#db.prepare(`SELECT v.state FROM jobs j JOIN validation_jobs v ON v.job_id=j.validation_job_id
          WHERE j.job_id=?`).get(jobId) as {state:string}|undefined : undefined;
        if (!validation || ["queued", "assigned", "submitted"].includes(validation.state))
          throw new RangeError(`job ${jobId} is still an active lease`);
      }
      if (job.submission_id === null) continue;
      const pendingIngestion = this.#db.prepare(`SELECT 1 FROM outbox WHERE kind='ingest-submission'
        AND dispatched_at_ms IS NULL AND json_extract(payload_json, '$.submissionId')=? LIMIT 1`).get(job.submission_id);
      if (pendingIngestion) throw new RangeError(`job ${jobId} still has pending ingestion`);
      const unfinishedReplay = this.#db.prepare(`SELECT 1 FROM submission_replay_claims c JOIN replay_jobs r ON r.replay_id=c.replay_id
        WHERE c.submission_id=? AND r.state IN ('queued','running') LIMIT 1`).get(job.submission_id);
      if (unfinishedReplay) throw new RangeError(`job ${jobId} still has an unfinished winner replay`);
      const undeliveredReplay = this.#db.prepare(`SELECT 1 FROM submission_replay_claims c JOIN outbox o
        ON o.outbox_id='replay:'||c.replay_id WHERE c.submission_id=? AND o.dispatched_at_ms IS NULL LIMIT 1`).get(job.submission_id);
      if (undeliveredReplay) throw new RangeError(`job ${jobId} still has an undispatched replay task`);
    }
  }

  #tombstoneRange?: boolean;
  #tombstonesHaveRange(): boolean {
    return this.#tombstoneRange ??= (this.#db.prepare("PRAGMA table_info(accepted_submission_tombstones)").all() as Array<{ name: string }>)
      .some(column => column.name === "range_id");
  }

  #pruneBatches(campaignId: string, semanticsRevision: string): void {
    const stale = this.#db.prepare(`SELECT program_length, output_length FROM leaderboard_score_batches
      WHERE campaign_id=? AND semantics_revision=? AND output_length NOT IN (
        SELECT output_length FROM leaderboard_score_batches WHERE campaign_id=? AND semantics_revision=?
          AND program_length=leaderboard_score_batches.program_length
        ORDER BY length(output_length) DESC, output_length DESC LIMIT 100
      )`).all(campaignId, semanticsRevision, campaignId, semanticsRevision) as Array<{program_length:number;output_length:string}>;
    const remove = this.#db.prepare(`DELETE FROM leaderboard_score_batches WHERE campaign_id=? AND semantics_revision=?
      AND program_length=? AND output_length=?`);
    for (const row of stale) remove.run(campaignId, semanticsRevision, row.program_length, row.output_length);
  }

  #deleteAcceptedOperationalJobs(acceptedJobIds: string[], cleanupJobIds: string[]): void {
    for (const jobId of acceptedJobIds) {
      const submission = this.#db.prepare(`SELECT r.submission_id, j.account_id, j.campaign_id
        FROM submission_receipts r JOIN jobs j ON j.job_id=r.job_id WHERE j.job_id=?`).get(jobId) as
        {submission_id:string;account_id:string;campaign_id:string};
      this.#db.prepare(`INSERT INTO account_campaign_progress (account_id, campaign_id, submitted_units)
        VALUES (?, ?, 1) ON CONFLICT(account_id, campaign_id) DO UPDATE SET submitted_units=submitted_units+1`)
        .run(submission.account_id, submission.campaign_id);
    }
    for (const jobId of cleanupJobIds) {
      const submission = this.#db.prepare(`SELECT r.submission_id,r.generation,r.content_hash,r.received_at_ms,
        j.account_id,j.campaign_id FROM submission_receipts r JOIN jobs j ON j.job_id=r.job_id WHERE r.job_id=?`).get(jobId) as
        {submission_id:string;generation:string;content_hash:string;received_at_ms:number;account_id:string;campaign_id:string}|undefined;
      this.#db.prepare("DELETE FROM reported_intervals WHERE job_id=?").run(jobId);
      if (submission) {
        this.#db.prepare(`INSERT INTO accepted_submission_tombstones
          (submission_id,job_id,generation,content_hash,account_id,campaign_id,received_at_ms)
          VALUES (?,?,?,?,?,?,?) ON CONFLICT(submission_id) DO NOTHING`)
          .run(submission.submission_id,jobId,submission.generation,submission.content_hash,submission.account_id,
            submission.campaign_id,submission.received_at_ms);
        // Record the range so compaction can delete the tombstone with it (Proposal 046).
        if (this.#tombstonesHaveRange()) this.#db.prepare(`UPDATE accepted_submission_tombstones SET range_id=
            (SELECT validation_range_id FROM jobs WHERE job_id=?) WHERE submission_id=?`).run(jobId, submission.submission_id);
        this.#db.prepare("DELETE FROM submission_replay_claims WHERE submission_id=?").run(submission.submission_id);
        this.#db.prepare("DELETE FROM submission_receipts WHERE submission_id=?").run(submission.submission_id);
      }
      this.#db.prepare("DELETE FROM lease_requests WHERE job_id=?").run(jobId);
      this.#db.prepare("DELETE FROM returned_jobs WHERE job_id=?").run(jobId);
      this.#db.prepare("DELETE FROM jobs WHERE job_id=?").run(jobId);
    }
  }
}

function validateInput(input: Parameters<SqliteLeaderboardProductStore["commitAcceptedRange"]>[0]): void {
  for (const [value, name] of [[input.decisionId,"decisionId"],[input.campaignId,"campaignId"],[input.semanticsRevision,"semanticsRevision"]] as const)
    if (typeof value !== "string" || !value) throw new TypeError(`${name} must be non-empty`);
  if (!Number.isSafeInteger(input.committedAtMs) || input.committedAtMs < 0) throw new RangeError("committedAtMs must be a non-negative safe integer");
  if (new Set(input.acceptedJobIds).size !== input.acceptedJobIds.length || input.acceptedJobIds.some(id => !id))
    throw new RangeError("acceptedJobIds must contain unique non-empty IDs");
  if (input.cleanupJobIds && (new Set(input.cleanupJobIds).size !== input.cleanupJobIds.length || input.cleanupJobIds.some(id => !id)))
    throw new RangeError("cleanupJobIds must contain unique non-empty IDs");
  for (const ties of input.unlistedTies ?? []) {
    if (!Number.isSafeInteger(ties.count) || ties.count < 1 ||
        !input.programs.some(program => program.programLength === ties.programLength && program.outputLength === ties.outputLength))
      throw new RangeError("unlisted ties need a positive count and a listed program with the same length and score");
  }
  const candidates = new Set<string>();
  for (const program of input.programs) {
    if (!Number.isSafeInteger(program.programLength) || program.programLength < 1 || program.programLength > 16 ||
        !/^\d+$/.test(program.outputLength) || !/^\d+$/.test(program.candidateId) ||
        !/^\d+$/.test(program.candidateRange.startId) || !/^\d+$/.test(program.candidateRange.endId) ||
        BigInt(program.candidateId) < BigInt(program.candidateRange.startId) || BigInt(program.candidateId) >= BigInt(program.candidateRange.endId)) {
      throw new RangeError("accepted program contains invalid score, length, candidate ID, or range");
    }
    const key = `${program.programLength}:${program.candidateId}`;
    if (candidates.has(key)) throw new RangeError("accepted program candidate must be unique per program length");
    candidates.add(key);
    if (new Set(program.contributors.map(c => c.accountId)).size !== program.contributors.length ||
        program.contributors.some(c => !c.accountId || !["primary","replay","tie-break"].includes(c.role) || !["trusted","untrusted"].includes(c.assuranceLabel)))
      throw new RangeError("each accepted program needs unique contributors with valid role and assurance labels");
  }
}

function hashPayload(input: Parameters<SqliteLeaderboardProductStore["commitAcceptedRange"]>[0]): string {
  const canonical = { campaignId: input.campaignId, semanticsRevision: input.semanticsRevision,
    acceptedJobIds: [...input.acceptedJobIds].sort(),
    cleanupJobIds: [...(input.cleanupJobIds ?? input.acceptedJobIds)].sort(),
    ...(input.unlistedTies?.length ? { unlistedTies: input.unlistedTies } : {}),
    programs: [...input.programs].sort((a,b) => {
      const lengthOrder = a.programLength - b.programLength;
      if (lengthOrder !== 0) return lengthOrder;
      const left = BigInt(a.candidateId), right = BigInt(b.candidateId);
      return left < right ? -1 : left > right ? 1 : 0;
    })
      .map(p => ({...p, contributors:[...p.contributors].sort((a,b) => a.accountId.localeCompare(b.accountId))})) };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
