import assert from "node:assert/strict";
import test from "node:test";
import { DynamoApplicationPort } from "./dynamo-application-port.ts";

const run = { runId: "r", guestId: "g", campaignId: "c", length: 1, state: "active", stopCondition: { kind: "count" },
  candidateAllowance: "1", allocatedCandidates: "0", outstandingUnits: 0, outstandingCandidates: "0", submittedCandidates: "0",
  createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null } as const;

test("Dynamo ApplicationPort composes adapters, binds owner, and wires due lease recovery", async () => {
  let recover: ((runId: string, ownerId: string) => Promise<number>) | undefined, recovered: unknown;
  const calls: string[] = [];
  const guestRuns = { createGuestSession: () => ({ guestId: "g", createdAt: run.createdAt }), guestForTokenHash: () => "g",
    createRun: () => run, getRun: () => run };
  const leases = { setDueLeaseRecovery(callback: typeof recover) { recover = callback; }, leaseOutcome: async (_input: unknown, ownerId: string) => {
    calls.push(`lease:${ownerId}`); return { status: "waiting", reason: "exhausted" };
  } };
  const lifecycle = { runStatus: async (_id: string, ownerId: string) => { calls.push(`status:${ownerId}`); return { outstandingLeases: [],
    nextCursor: null, outstandingUnits: 0, outstandingCandidates: "0", submittedCandidates: "0" }; },
    pauseRun: async (_id: string, ownerId: string) => { calls.push(`pause:${ownerId}`); return run; },
    resumeRun: async (_id: string, ownerId: string) => { calls.push(`resume:${ownerId}`); return { run, returnedCount: 0, nextCursor: null }; },
    stopRun: async (_id: string, ownerId: string) => { calls.push(`stop:${ownerId}`); return { run, returnedCount: 0, nextCursor: null }; },
    renewLease: async (_input: unknown, ownerId: string) => { calls.push(`renew:${ownerId}`); return { status: "stale" }; },
    recoverDueLeases: async (limit: number, runId?: string, ownerId?: string) => { recovered = { limit, runId, ownerId }; return 0; } };
  const receipts = { receive: async (command: any) => { calls.push(`receipt:${command.ownerId}`); return { submissionId: command.submissionId,
    jobId: command.assignment.jobId, contentHash: command.contentHash, state: "received", validation: "pending", receivedAt: run.createdAt,
    result: command.result }; } };
  const reads = { listRunReceipts: async () => ({ items: [], nextCursor: null }), listRunEvidence: async () => ({ items: [], nextCursor: null }),
    listEvidenceWinners: async () => ({ items: [], nextCursor: null }), pendingIngestionCount: async () => 0 };
  const port = new DynamoApplicationPort({ guestRuns: guestRuns as any, leases: leases as any, lifecycle: lifecycle as any,
    receipts: receipts as any, ingestion: {} as any, reads });
  assert.ok(recover);
  await recover!("r", "g");
  assert.deepEqual(recovered, { limit: 32, runId: "r", ownerId: "g" });
  await port.leaseOutcome({ runId: "r", requestId: "request", requestedCandidates: "1", leaseDurationMs: 1000 });
  await port.runStatus("r");
  await port.pauseRun("r");
  assert.deepEqual(calls, ["lease:g", "status:g", "pause:g"]);
  assert.deepEqual(await port.listRunReceipts("r"), { items: [], nextCursor: null });
  assert.equal(await port.pendingIngestionCount("r"), 0);
});
