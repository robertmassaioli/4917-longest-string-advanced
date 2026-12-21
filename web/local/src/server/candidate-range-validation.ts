import Database from "better-sqlite3";
import { CONTRIBUTION_DAILY_TOTALS_DDL, utcDay } from "../stores/profile-schema.ts";
import { RANGE_STATUS_DDL, backfillRangeStatus, syncRangeStatus } from "./range-status.ts";
import type { CandidateRangeValidationPort, CandidateValidationJob as ValidationJob, CandidateValidationRange as ValidationRange, CandidateValidationRole as ValidationRole, CandidateValidationState as ValidationState } from "../../../../coordinator/core/candidate-range-validation-port.ts";

/** SQLite-backed policy service for candidate-range assignment, validation and adjudication. */
export class CandidateRangeValidationService implements CandidateRangeValidationPort {
  readonly #db: Database.Database;
  readonly #ownsDb: boolean;
  readonly #clock: () => number;
  readonly #id: () => string;
  static readonly INVALID_PENALTY = 1;
  static readonly RELIABILITY_POLICY_VERSION = "credit-reliability-v1";

  constructor(path: string | Database.Database, options: { clock?: () => number; idFactory?: () => string } = {}) {
    this.#clock = options.clock ?? Date.now; this.#id = options.idFactory ?? (() => crypto.randomUUID());
    this.#ownsDb = typeof path === "string"; this.#db = typeof path === "string" ? new Database(path) : path; this.#db.pragma("foreign_keys=ON");
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS validation_accounts(account_id TEXT PRIMARY KEY, reliability INTEGER NOT NULL DEFAULT 5, trusted INTEGER NOT NULL DEFAULT 0, credit INTEGER NOT NULL DEFAULT 0, search_credit INTEGER NOT NULL DEFAULT 0, validation_credit INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS validation_ranges(range_id TEXT PRIMARY KEY, state TEXT NOT NULL, cycle INTEGER NOT NULL DEFAULT 1, expiries INTEGER NOT NULL DEFAULT 0, reason TEXT, ingestion_complete INTEGER NOT NULL DEFAULT 0, cleanup_eligible_at INTEGER);
      CREATE TABLE IF NOT EXISTS validation_jobs(job_id TEXT PRIMARY KEY, range_id TEXT NOT NULL REFERENCES validation_ranges(range_id), role TEXT NOT NULL, cycle INTEGER NOT NULL, account_id TEXT, trusted INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0, expires_at INTEGER, state TEXT NOT NULL, finding TEXT, valid INTEGER, raw_present INTEGER NOT NULL DEFAULT 0, credited INTEGER NOT NULL DEFAULT 0, negative_recorded INTEGER NOT NULL DEFAULT 0, UNIQUE(range_id,role,cycle));
      CREATE TABLE IF NOT EXISTS validation_job_history(job_id TEXT NOT NULL, generation INTEGER NOT NULL, account_id TEXT NOT NULL, trusted INTEGER NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(job_id,generation));
      CREATE TABLE IF NOT EXISTS validation_cycles(range_id TEXT NOT NULL, cycle INTEGER NOT NULL, expiries INTEGER NOT NULL, decision TEXT NOT NULL, PRIMARY KEY(range_id,cycle));
      CREATE TABLE IF NOT EXISTS validation_events(event_key TEXT PRIMARY KEY, account_id TEXT NOT NULL, delta INTEGER NOT NULL, reason TEXT NOT NULL, policy_version TEXT NOT NULL);
    `);
    const rangeColumns = this.#db.prepare("PRAGMA table_info(validation_ranges)").all() as Array<{ name: string }>;
    const accountColumns = this.#db.prepare("PRAGMA table_info(validation_accounts)").all() as Array<{name:string}>;
    if (!accountColumns.some(column => column.name === "search_credit")) this.#db.exec("ALTER TABLE validation_accounts ADD COLUMN search_credit INTEGER NOT NULL DEFAULT 0");
    if (!accountColumns.some(column => column.name === "validation_credit")) this.#db.exec("ALTER TABLE validation_accounts ADD COLUMN validation_credit INTEGER NOT NULL DEFAULT 0");
    if (!rangeColumns.some(column => column.name === "ingestion_complete")) this.#db.exec("ALTER TABLE validation_ranges ADD COLUMN ingestion_complete INTEGER NOT NULL DEFAULT 0");
    if (!rangeColumns.some(column => column.name === "cleanup_eligible_at")) this.#db.exec("ALTER TABLE validation_ranges ADD COLUMN cleanup_eligible_at INTEGER");
    this.#db.exec("CREATE INDEX IF NOT EXISTS validation_ranges_cleanup ON validation_ranges(state, ingestion_complete, cleanup_eligible_at, range_id)");
    // Profile range-status counts read one account's primary jobs (Proposal 045).
    this.#db.exec("CREATE INDEX IF NOT EXISTS validation_jobs_by_account ON validation_jobs(account_id, role)");
    this.#db.exec(CONTRIBUTION_DAILY_TOTALS_DDL);
    // Range-status counters replace scanning validation_jobs (Proposal 046).
    this.#db.exec(RANGE_STATUS_DDL);
    backfillRangeStatus(this.#db);
  }
  close(): void { if (this.#ownsDb) this.#db.close(); }
  ensureAccount(accountId: string, trusted = false): void {
    this.#db.prepare("INSERT INTO validation_accounts(account_id,reliability,trusted) VALUES(?,5,?) ON CONFLICT(account_id) DO UPDATE SET trusted=excluded.trusted").run(accountId, +trusted);
  }
  /** Create a default account for a live lease without changing administrator trust settings. */
  ensureAccountIfMissing(accountId: string): void {
    this.#db.prepare("INSERT OR IGNORE INTO validation_accounts(account_id,reliability,trusted) VALUES(?,5,0)").run(accountId);
  }
  account(accountId: string): { reliability: number; trusted: boolean; credit: number; searchCredit:number; validationCredit:number } {
    const r = this.#db.prepare("SELECT reliability,trusted,credit,search_credit,validation_credit FROM validation_accounts WHERE account_id=?").get(accountId) as any;
    if (!r) throw new RangeError("account does not exist"); return { reliability: r.reliability, trusted: !!r.trusted, credit: r.credit, searchCredit:r.search_credit, validationCredit:r.validation_credit };
  }
  createRange(rangeId: string, primaryJobId?: string): void {
    this.#db.prepare("INSERT INTO validation_ranges(range_id,state) VALUES(?,'primary_available')").run(rangeId);
    this.#queue(rangeId, "primary", primaryJobId);
  }
  range(rangeId: string): ValidationRange {
    const r = this.#db.prepare("SELECT range_id,state,cycle,expiries,reason FROM validation_ranges WHERE range_id=?").get(rangeId) as any;
    if (!r) throw new RangeError("range does not exist"); return r;
  }
  job(jobId: string): ValidationJob {
    const r = this.#db.prepare("SELECT * FROM validation_jobs WHERE job_id=?").get(jobId) as any;
    if (!r) throw new RangeError("job does not exist"); return this.#job(r);
  }
  jobs(rangeId: string): ValidationJob[] { return (this.#db.prepare("SELECT * FROM validation_jobs WHERE range_id=? ORDER BY rowid").all(rangeId) as any[]).map(r=>this.#job(r)); }
  #job(r: any): ValidationJob { return { jobId:r.job_id,rangeId:r.range_id,role:r.role,accountId:r.account_id,trusted:!!r.trusted,cycle:r.cycle,generation:r.generation,expiresAt:r.expires_at,state:r.state,finding:r.finding??undefined,valid:r.valid===null?undefined:!!r.valid,credited:!!r.credited }; }
  #queue(range: string, role: ValidationRole, requestedJobId?: string): string {
    const cycle=this.range(range).cycle;
    const base=requestedJobId??this.#id(); let jobId=base, suffix=1;
    while(this.#db.prepare("SELECT 1 FROM validation_jobs WHERE job_id=?").get(jobId)) jobId=`${base}:${suffix++}`;
    this.#db.prepare("INSERT INTO validation_jobs(job_id,range_id,role,cycle,state) VALUES(?,?,?, ?,'queued')").run(jobId,range,role,cycle); return jobId;
  }
  assign(rangeId: string, role: ValidationRole, accountId: string, leaseMs: number, jobId?: string): ValidationJob {
    if (!Number.isSafeInteger(leaseMs)||leaseMs<=0) throw new RangeError("lease duration must be positive");
    const now=this.#clock(); return this.#db.transaction(()=>{
      const a=this.account(accountId), range=this.range(rangeId);
      if(a.reliability<0) throw new RangeError("account Reliability is below zero");
      if(range.state==="needs_review"||["accepted","rejected"].includes(range.state)) throw new RangeError("range does not accept assignments");
      let row=this.#db.prepare("SELECT * FROM validation_jobs WHERE range_id=? AND role=? AND state='queued' ORDER BY rowid LIMIT 1").get(rangeId,role) as any;
      if(!row) throw new RangeError("no queued job for role");
      if(jobId && row.job_id!==jobId) throw new RangeError("queued validation job does not match the operational job");
      if(role!=="primary" && this.#db.prepare("SELECT 1 FROM validation_job_history WHERE job_id IN (SELECT job_id FROM validation_jobs WHERE range_id=?) AND account_id=? LIMIT 1").get(rangeId,accountId)) throw new RangeError("account must be distinct for validation roles");
      const generation=row.generation+1, expires=now+leaseMs;
      this.#db.prepare("UPDATE validation_jobs SET state='assigned',account_id=?,trusted=?,generation=?,expires_at=? WHERE job_id=?").run(accountId,+a.trusted,generation,expires,row.job_id);
      this.#db.prepare("INSERT INTO validation_job_history VALUES(?,?,?,?,?)").run(row.job_id,generation,accountId,+a.trusted,expires);
      if(role==="primary") {
        this.#db.prepare("UPDATE validation_ranges SET state='primary_assigned' WHERE range_id=?").run(rangeId);
        if(!a.trusted && !this.#db.prepare("SELECT 1 FROM validation_jobs WHERE range_id=? AND role='replay'").get(rangeId)) this.#queue(rangeId,"replay");
      } else this.#db.prepare("UPDATE validation_ranges SET state=? WHERE range_id=?").run(role==="replay"?"awaiting_replay":"tie_break_assigned",rangeId);
      syncRangeStatus(this.#db, rangeId);
      return this.job(row.job_id);
    }).immediate();
  }
  expire(jobId: string, generation: number): ValidationRange {
    const now=this.#clock(); return this.#db.transaction(()=>{
      const j=this.job(jobId); if(j.state!=="assigned"||j.generation!==generation||j.expiresAt>now) throw new RangeError("assignment has not expired or generation is stale");
      this.#db.prepare("UPDATE validation_jobs SET state='queued',account_id=NULL,expires_at=NULL WHERE job_id=?").run(jobId);
      this.#db.prepare("UPDATE validation_ranges SET expiries=expiries+1 WHERE range_id=?").run(j.rangeId);
      let r=this.range(j.rangeId); if(r.expiries>=50){this.#db.prepare("UPDATE validation_ranges SET state='needs_review',reason='expiry_limit' WHERE range_id=?").run(j.rangeId);r=this.range(j.rangeId);}
      syncRangeStatus(this.#db, j.rangeId);
      return r;
    }).immediate();
  }
  submitValidation(jobId: string,generation: number,finding: string,valid: boolean,receivedAtMs?: number): ValidationJob {
    const now=this.#clock(); return this.#db.transaction(()=>{
      const j=this.job(jobId);
      if(j.generation!==generation) throw new RangeError("expired or stale assignment");
      if(j.state!=="assigned") {
        if(j.finding===undefined&&j.state==="queued") throw new RangeError("expired or stale assignment");
        if(j.finding!==finding||j.valid!==valid||!["submitted","passed","failed","accepted","rejected"].includes(j.state))
          throw new RangeError("assignment already has a different submission or is not assigned");
        // A retry for the same job generation and content re-runs the
        // idempotent adjudication so lost acknowledgements cannot strand work.
        this.#adjudicate(j.rangeId);
        syncRangeStatus(this.#db, j.rangeId);
        return this.job(jobId);
      }
      // A timely receipt ends the lease. Server-side winner replay may finish
      // after the lease deadline, so validate against receipt time, not the
      // later time at which dependent evidence becomes available.
      const effectiveSubmissionTime=receivedAtMs??now;
      if(!Number.isSafeInteger(effectiveSubmissionTime)||effectiveSubmissionTime<0||effectiveSubmissionTime>j.expiresAt)
        throw new RangeError("expired or stale assignment");
      this.#db.prepare("UPDATE validation_jobs SET state='submitted',finding=?,valid=?,raw_present=1,expires_at=NULL WHERE job_id=?").run(finding,+valid,jobId);
      // A received primary result is one submitted range on the contributor's
      // public weekly activity, whatever its later validation outcome.
      if(j.role==="primary"&&j.accountId)this.#db.prepare(`INSERT INTO contribution_daily_totals(account_id,day,search,validation,ranges) VALUES(?,?,'0','0',1)
        ON CONFLICT(account_id,day) DO UPDATE SET ranges=ranges+1`).run(j.accountId,utcDay(effectiveSubmissionTime));
      if(valid){this.#db.prepare("UPDATE validation_jobs SET state='passed' WHERE job_id=?").run(jobId);}
      else {this.#db.prepare("UPDATE validation_jobs SET state='failed' WHERE job_id=?").run(jobId);this.#event(`invalid:${jobId}`,j.accountId,-CandidateRangeValidationService.INVALID_PENALTY,"individually_invalid");if(j.trusted)this.#db.prepare("UPDATE validation_ranges SET state='needs_review',reason='trusted_result_invalid' WHERE range_id=?").run(j.rangeId);}
      this.#adjudicate(j.rangeId); syncRangeStatus(this.#db, j.rangeId); return this.job(jobId);
    }).immediate();
  }
  #event(key:string,account:string,delta:number,reason:string):void {const changed=this.#db.prepare("INSERT OR IGNORE INTO validation_events VALUES(?,?,?,?,?)").run(key,account,delta,reason,CandidateRangeValidationService.RELIABILITY_POLICY_VERSION);if(changed.changes)this.#db.prepare("UPDATE validation_accounts SET reliability=reliability+? WHERE account_id=?").run(delta,account);}
  #adjudicate(range:string):void {
    let jobs=this.jobs(range); const primary=jobs.find(j=>j.role==="primary"), replay=jobs.find(j=>j.role==="replay"), tie=jobs.find(j=>j.role==="tie_break");
    if(primary?.valid===false||replay?.valid===false||tie?.valid===false){if(!(primary?.trusted&&primary.valid===false)&&!(replay?.trusted&&replay.valid===false)&&!(tie?.trusted&&tie.valid===false))this.#db.prepare("UPDATE validation_ranges SET state='needs_review',reason='invalid_result' WHERE range_id=? AND state!='accepted'").run(range);return;}
    if(primary?.trusted&&(primary.state==="passed"||primary.state==="accepted")) {
      if(replay?.state==="passed") {
        if(replay.finding===primary.finding)this.#accept(range,[primary,replay]);
        else this.#negative(replay);
      }
      this.#accept(range,[primary]);return;
    }
    if(!primary||!replay||primary.state!=="passed"||replay.state!=="passed")return;
    if(primary.finding===replay.finding){this.#accept(range,[primary,replay]);return;}
    if(primary.trusted!==replay.trusted){const trusted=primary.trusted?primary:replay, untrusted=primary.trusted?replay:primary;this.#accept(range,[trusted]);this.#negative(untrusted);return;}
    if(!tie){this.#queue(range,"tie_break");this.#db.prepare("UPDATE validation_ranges SET state='tie_break_assigned' WHERE range_id=?").run(range);return;}
    if(tie.state!=="passed")return;
    jobs=this.jobs(range);const votes=new Map<string,ValidationJob[]>();for(const j of jobs.filter(j=>j.valid===true)){const k=j.finding!;votes.set(k,[...(votes.get(k)??[]),j]);}
    const pair=[...votes.values()].find(v=>v.length===2);if(!pair){this.#db.prepare("UPDATE validation_ranges SET state='needs_review',reason='indecisive' WHERE range_id=?").run(range);return;}
    const outlier=jobs.find(j=>j.valid===true&&!pair.includes(j))!;
    for(const j of pair)this.#event(`agreement:${range}:${j.jobId}`,j.accountId,1,"three_way_agreement");
    this.#event(`outlier:${range}:${outlier.jobId}`,outlier.accountId,-10,"three_way_outlier");
    const trusted=jobs.filter(j=>j.valid===true&&j.trusted);
    const trustedOutlier=trusted.some(j=>j.jobId===outlier.jobId);
    if(trustedOutlier) {
      for(const j of pair)this.#negative(j);
      this.#db.prepare("UPDATE validation_jobs SET state='rejected' WHERE job_id IN (?,?) AND state='passed'").run(pair[0].jobId,pair[1].jobId);
      this.#accept(range,[]);
      this.#db.prepare("UPDATE validation_jobs SET state='accepted' WHERE job_id=? AND state='passed'").run(outlier.jobId);
      return;
    }
    if(trusted.length===1) this.#negative(outlier);
    this.#accept(range,pair);
  }
  #negative(job:ValidationJob):void {const changed=this.#db.prepare("UPDATE validation_jobs SET negative_recorded=1,state='rejected' WHERE job_id=? AND negative_recorded=0").run(job.jobId);if(changed.changes)this.#db.prepare("INSERT OR IGNORE INTO validation_events VALUES(?,?,?,?,?)").run(`negative:${job.jobId}`,job.accountId,0,"trusted_override_discrepancy","negative-outcome-v1");}
  #accept(range:string,jobs:ValidationJob[]):void {this.#db.prepare("UPDATE validation_ranges SET state='accepted',reason=NULL WHERE range_id=? AND state!='accepted'").run(range);for(const j of jobs){const c=this.#db.prepare("UPDATE validation_jobs SET state='accepted',credited=1 WHERE job_id=? AND credited=0").run(j.jobId);if(c.changes){const category=j.role==="primary"?"search_credit":"validation_credit";this.#db.prepare(`UPDATE validation_accounts SET credit=credit+1,${category}=${category}+1 WHERE account_id=?`).run(j.accountId);this.#event(`accepted:${j.jobId}`,j.accountId,1,"fully_validated_job");}} }
  adminSelect(rangeId:string,jobId:string):void {this.#db.transaction(()=>{const j=this.job(jobId);if(j.rangeId!==rangeId||j.valid!==true)throw new RangeError("review selection must be a passing result for this range");const r=this.range(rangeId);if(r.state==="accepted"&&j.state==="accepted")return;if(r.state!=="needs_review")throw new RangeError("range is not under review");this.#accept(rangeId,[j]);syncRangeStatus(this.#db,rangeId);}).immediate();}
  adminRejectAllAndRestart(rangeId:string):void {this.#db.transaction(()=>{const r=this.range(rangeId);if(r.state!=="needs_review")throw new RangeError("range is not under review");this.#db.prepare("INSERT INTO validation_cycles VALUES(?,?,?,'rejected_all_restart')").run(rangeId,r.cycle,r.expiries);this.#db.prepare("UPDATE validation_jobs SET state='rejected' WHERE range_id=? AND cycle=? AND state NOT IN ('failed','rejected')").run(rangeId,r.cycle);this.#db.prepare("UPDATE validation_ranges SET cycle=cycle+1,expiries=0,state='primary_available',reason=NULL,ingestion_complete=0,cleanup_eligible_at=NULL WHERE range_id=?").run(rangeId);this.#queue(rangeId,"primary");syncRangeStatus(this.#db,rangeId);}).immediate();}
  #cleanupRange(rangeId:string):number {return this.#db.transaction(()=>{
    const range=this.#db.prepare("SELECT state,ingestion_complete FROM validation_ranges WHERE range_id=?").get(rangeId) as {state:string;ingestion_complete:number}|undefined;
    if(!range||!range.ingestion_complete||!["accepted","rejected"].includes(range.state))return 0;
    if(this.#db.prepare("SELECT 1 FROM validation_jobs WHERE range_id=? AND state IN ('queued','assigned','submitted') LIMIT 1").get(rangeId))return 0;
    this.#db.prepare("UPDATE validation_ranges SET cleanup_eligible_at=COALESCE(cleanup_eligible_at,?) WHERE range_id=?").run(this.#clock(),rangeId);
    return this.#db.prepare("UPDATE validation_jobs SET raw_present=0 WHERE range_id=? AND raw_present=1").run(rangeId).changes;
  }).immediate();}
  /** Persist ingestion completion and clear raw findings if all terminal-state checks pass. */
  markIngestionComplete(rangeId:string):void {this.#db.prepare("UPDATE validation_ranges SET ingestion_complete=1 WHERE range_id=?").run(rangeId);}
  cleanup(rangeId:string,ingestionComplete:boolean):number {if(!ingestionComplete)return 0;this.markIngestionComplete(rangeId);return this.#cleanupRange(rangeId);}
  /** Process a bounded batch of durably eligible ranges; callers may retry after restart. */
  cleanupEligible(limit=100):number {
    if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw new RangeError("cleanup batch limit must be between 1 and 1000");
    const ids=this.#db.prepare(`SELECT r.range_id FROM validation_ranges r WHERE r.ingestion_complete=1 AND r.state IN ('accepted','rejected')
      AND EXISTS(SELECT 1 FROM validation_jobs j WHERE j.range_id=r.range_id AND j.raw_present=1)
      AND NOT EXISTS(SELECT 1 FROM validation_jobs j WHERE j.range_id=r.range_id AND j.state IN ('queued','assigned','submitted'))
      ORDER BY r.range_id LIMIT ?`).all(limit) as Array<{range_id:string}>;
    return ids.reduce((count,{range_id})=>count+this.#cleanupRange(range_id),0);
  }
  rawPresent(jobId:string):boolean {return !!(this.#db.prepare("SELECT raw_present FROM validation_jobs WHERE job_id=?").get(jobId) as any)?.raw_present;}
  cycleHistory(rangeId:string):Array<{cycle:number;expiries:number;decision:string}>{return this.#db.prepare("SELECT cycle,expiries,decision FROM validation_cycles WHERE range_id=? ORDER BY cycle").all(rangeId) as any;}
}
