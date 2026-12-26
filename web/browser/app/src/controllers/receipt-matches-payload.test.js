import assert from "node:assert/strict";
import test from "node:test";
import { receiptMatchesPayload } from "../../../upload-queue.js";

const result = {
  kind: "candidate_range",
  jobId: "job-1",
  campaignId: "campaign-1",
  runId: "run-1",
  leaseGeneration: "4",
  evaluator: { semanticsRevision: "sem-v1", buildId: "build-1" },
  outcomes: { halted: "1", cycled: "2", pruned: "3", errors: "0" },
  winnersByLength: {
    2: { bestScore: "10", winners: [{ id: "129" }, { id: "128" }] },
    1: { bestScore: "5", winners: [{ id: "7" }] },
  },
};

function payload() {
  return {
    submissionId: "submission-1",
    assignment: { jobId: "job-1", campaignId: "campaign-1", runId: "run-1", lease: { generation: "4" } },
    result: structuredClone(result),
  };
}

test("matches equivalent receipt despite key ordering and protocolVersion metadata", () => {
  const record = payload();
  const receiptResult = {
    protocolVersion: 3,
    winnersByLength: {
      1: { winners: [{ id: "7" }], bestScore: "5" },
      2: { winners: [{ id: "128" }, { id: "129" }], bestScore: "10" },
    },
    outcomes: { errors: 0, pruned: 3, cycled: 2, halted: 1 },
    evaluator: { buildId: "build-1", semanticsRevision: "sem-v1" },
    leaseGeneration: 4,
    runId: "run-1",
    campaignId: "campaign-1",
    jobId: "job-1",
    kind: "candidate_range",
  };
  const receipt = {
    state: "received",
    validation: "pending",
    submissionId: "submission-1",
    jobId: "job-1",
    result: receiptResult,
  };

  assert.equal(receiptMatchesPayload(receipt, record), true);
});

test("rejects a receipt when a result outcome differs", () => {
  const record = payload();
  const receipt = {
    state: "received",
    validation: "pending",
    submissionId: "submission-1",
    jobId: "job-1",
    result: structuredClone(result),
  };
  receipt.result.outcomes.cycled = "9";

  assert.equal(receiptMatchesPayload(receipt, record), false);
});

test("rejects a receipt when the tie count differs", () => {
  const record = payload();
  record.result.winnersByLength[2].tiedPrograms = "5000";
  const receipt = { state: "received", validation: "pending", submissionId: "submission-1", jobId: "job-1",
    result: structuredClone(record.result) };
  assert.equal(receiptMatchesPayload(receipt, record), true);
  receipt.result.winnersByLength[2].tiedPrograms = "4999";
  assert.equal(receiptMatchesPayload(receipt, record), false);
});

test("a saved result that lists every tie matches its trimmed receipt", () => {
  const record = payload();
  const winners = Array.from({ length: 1500 }, (_, index) => ({ id: String(1000 + index) }));
  record.result.winnersByLength = { 16: { bestScore: "50", winners } };
  const receipt = { state: "received", validation: "pending", submissionId: "submission-1", jobId: "job-1",
    result: { ...structuredClone(result), winnersByLength: { 16: { bestScore: "50", winners: winners.slice(0, 1000), tiedPrograms: "1500" } } } };
  assert.equal(receiptMatchesPayload(receipt, record), true);
});
