import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { canonicalUnitResultBytes, parseCanonicalUnitResult } from "../../shared/domain.ts";
import type { ReceiptCommand, ReceiptStore } from "../../coordinator/core/receipt-store.ts";
import { createReceiptApiGatewayHandler, type ReceiptGatewayEvent } from "./receipt-api-gateway.ts";
import type { SubmissionReceipt } from "../../coordinator/core/contracts.ts";

const assignment = {
  protocolVersion: 1, kind: "assigned-interval", jobId: "job-api", campaignId: "campaign-api", runId: "run-api", length: 2,
  interval: { startId: "128", endId: "129" }, lease: { generation: "1", token: "lease-token", expiresAt: "2027-01-01T00:00:10Z" },
  evaluator: { semanticsRevision: "api-v1", buildId: "api-test" },
};
const result = {
  protocolVersion: 1, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId, runId: assignment.runId,
  length: 2, interval: assignment.interval, leaseGeneration: "1", evaluator: assignment.evaluator,
  outcomes: { halted: "0", cycled: "0", pruned: "1", errors: "0" }, bestScore: null, winners: [],
};
const canonical = parseCanonicalUnitResult(result, assignment);
const contentHash = createHash("sha256").update(canonicalUnitResultBytes(canonical), "utf8").digest("hex");
function event(body: unknown, extra: Partial<ReceiptGatewayEvent> = {}): ReceiptGatewayEvent {
  return { rawPath: "/api/runs/run-api/results", requestContext: { http: { method: "POST" } },
    headers: { origin: "https://example.test", cookie: `p18_guest=${"a".repeat(43)}` }, body: JSON.stringify(body), ...extra };
}
function guestRuns(ownerId = "principal-7", runOwnerId = ownerId) {
  const token = "a".repeat(43), tokenHash = createHash("sha256").update(token).digest("hex");
  return { guestForTokenHash: (hash: string) => hash === tokenHash ? ownerId : undefined,
    getRun: (runId: string) => runId === "run-api" ? { runId, guestId: runOwnerId } as any : undefined };
}

test("gateway handler uses injected auth and returns 202 only after ReceiptStore resolves", async () => {
  let received: ReceiptCommand | undefined;
  const store: ReceiptStore = { receive(command) {
    received = command;
    const receipt: SubmissionReceipt = { submissionId: command.submissionId, jobId: command.assignment.jobId,
      contentHash: command.contentHash, state: "received", validation: "pending", receivedAt: "2026-12-06T00:00:00.000Z",
      result: command.result };
    return receipt;
  } };
  const handler = createReceiptApiGatewayHandler({ publicOrigin: "https://example.test", store, guestRuns: guestRuns() });
  const response = await handler(event({ submissionId: "submission-api", assignment, result, contentHash }));
  assert.equal(response.statusCode, 202);
  assert.equal(response.headers["cache-control"], "no-store, private");
  assert.equal(received?.ownerId, "principal-7");
  assert.equal(received?.assignment.interval.startId, "128");
  assert.equal(received?.contentHash, contentHash);
  assert.equal(JSON.parse(response.body).receipt.validation, "pending");
  assert.equal((await handler(event({ submissionId: "submission-api", assignment, result, contentHash },
    { headers: { origin: "https://attacker.test" } }))).statusCode, 403);
});

test("gateway handler rejects missing auth, oversized/malformed bodies, and run mismatch", async () => {
  let calls = 0;
  const store: ReceiptStore = { receive: () => { calls++; throw new Error("must not reach store"); } };
  const denied = createReceiptApiGatewayHandler({ publicOrigin: "https://example.test", store, guestRuns: guestRuns() });
  assert.equal((await denied(event({}, { headers: { origin: "https://example.test" } }))).statusCode, 401);

  const authorized = createReceiptApiGatewayHandler({ publicOrigin: "https://example.test", store, guestRuns: guestRuns("principal"), maxBodyBytes: 100 });
  assert.equal((await authorized(event({}, { body: "x".repeat(101) }))).statusCode, 413);
  const normalSize = createReceiptApiGatewayHandler({ publicOrigin: "https://example.test", store, guestRuns: guestRuns("principal") });
  const otherAssignment = { ...assignment, runId: "other" };
  const otherResult = { ...result, runId: "other" };
  const otherCanonical = parseCanonicalUnitResult(otherResult, otherAssignment);
  const otherHash = createHash("sha256").update(canonicalUnitResultBytes(otherCanonical), "utf8").digest("hex");
  const mismatch = await normalSize(event({ submissionId: "x", assignment: otherAssignment, result: otherResult, contentHash: otherHash }));
  assert.equal(mismatch.statusCode, 409);
  const foreign = createReceiptApiGatewayHandler({ publicOrigin: "https://example.test", store, guestRuns: guestRuns("other", "principal") });
  assert.equal((await foreign(event({ submissionId: "x", assignment, result, contentHash }))).statusCode, 404);
  assert.equal(calls, 0);
});

test("gateway maps stale receipt conflicts to 409 and storage failures to retryable 503", async () => {
  const body = { submissionId: "submission-api", assignment, result, contentHash };
  const stale = createReceiptApiGatewayHandler({ publicOrigin: "https://example.test", store: { receive: () => { throw new RangeError("lease is stale"); } },
    guestRuns: guestRuns("principal") });
  assert.equal((await stale(event(body))).statusCode, 409);
  const unavailable = createReceiptApiGatewayHandler({ publicOrigin: "https://example.test", store: { receive: () => { throw new Error("backend down"); } },
    guestRuns: guestRuns("principal") });
  assert.equal((await unavailable(event(body))).statusCode, 503);
});
