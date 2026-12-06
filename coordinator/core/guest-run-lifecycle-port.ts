import type { LeaseRenewalOutcome, LeaseRenewalRequest, Run, RunStatus, RunStatusOptions } from "./contracts.ts";

export interface RunLifecyclePage {
  run: Run;
  returnedCount: number;
  nextCursor: string | null;
}

/** Cookie-authorized lifecycle slice; intentionally smaller than ApplicationPort. */
export interface GuestRunLifecyclePort {
  runStatus(runId: string, ownerId: string, options?: RunStatusOptions): Promise<RunStatus>;
  pauseRun(runId: string, ownerId: string): Promise<Run>;
  resumeRun(runId: string, ownerId: string): Promise<RunLifecyclePage>;
  stopRun(runId: string, ownerId: string, limit?: number, cursor?: string): Promise<RunLifecyclePage>;
  renewLease(input: LeaseRenewalRequest, ownerId: string): Promise<LeaseRenewalOutcome>;
}
