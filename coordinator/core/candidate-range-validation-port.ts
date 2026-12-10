/** Framework-independent interface for candidate-range validation state transitions. */
export type CandidateValidationRole = "primary" | "replay" | "tie_break";
export type CandidateValidationState = "queued" | "assigned" | "submitted" | "passed" | "failed" | "accepted" | "rejected";
export interface CandidateValidationJob {
  jobId: string; rangeId: string; role: CandidateValidationRole; accountId: string; trusted: boolean;
  cycle: number; generation: number; expiresAt: number; state: CandidateValidationState; finding?: string; valid?: boolean; credited: boolean;
}
export interface CandidateValidationRange { rangeId: string; state: string; cycle: number; expiries: number; reason: string | null; }
export interface CandidateValidationAccount { reliability: number; trusted: boolean; credit: number; searchCredit: number; validationCredit: number; }
export interface CandidateValidationCycle { cycle: number; expiries: number; decision: string; }
export interface CandidateRangeValidationPort {
  ensureAccount(accountId: string, trusted?: boolean): void;
  account(accountId: string): CandidateValidationAccount;
  createRange(rangeId: string, primaryJobId?: string): void;
  range(rangeId: string): CandidateValidationRange;
  job(jobId: string): CandidateValidationJob;
  jobs(rangeId: string): CandidateValidationJob[];
  assign(rangeId: string, role: CandidateValidationRole, accountId: string, leaseMs: number, jobId?: string): CandidateValidationJob;
  expire(jobId: string, generation: number): CandidateValidationRange;
  /** Supply the canonical range-finding key after validating this job's own result and assignment. Exact retries are idempotent; conflicting payloads are rejected. */
  submitValidation(jobId: string, generation: number, finding: string, valid: boolean, receivedAtMs?: number): CandidateValidationJob;
  adminSelect(rangeId: string, jobId: string): void;
  adminRejectAllAndRestart(rangeId: string): void;
  cleanup(rangeId: string, ingestionComplete: boolean): number;
  /** Persist completion of range-dependent ingestion for cleanup discovery after restart. */
  markIngestionComplete(rangeId: string): void;
  /** Clear raw findings for a bounded batch of ranges whose durable ingestion and adjudication are complete. */
  cleanupEligible(limit?: number): number;
  rawPresent(jobId: string): boolean;
  cycleHistory(rangeId: string): CandidateValidationCycle[];
}
