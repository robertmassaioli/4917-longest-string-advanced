import type { Awaitable } from "./contracts.ts";

export interface VerificationPlanClaim {
  planId: string;
  generation: string;
  token: string;
  leaseUntilMs: number;
  contentHash: string;
  semanticsRevision: string;
  evaluatorBuildId: string;
}

export interface VerificationPlanPage {
  planId: string;
  fromIndex: number;
  nextIndex: number;
  totalWinners: number;
  complete: boolean;
}

export interface VerificationPlanDuePage {
  planIds: string[];
  cursor?: Record<string, unknown>;
}

/** Durable planner boundary. Each call creates at most twenty winner replay jobs. */
export interface VerificationPlanStore {
  claimVerificationPlan(planId: string, leaseMs: number): Awaitable<VerificationPlanClaim | null>;
  expandVerificationPlan(claim: VerificationPlanClaim, limit: number): Awaitable<VerificationPlanPage>;
  listDueVerificationPlans(shard: string, limit: number, cursor?: Record<string, unknown>): Awaitable<VerificationPlanDuePage>;
}
