import test from "node:test";
import assert from "node:assert/strict";
import { CANDIDATE_RANGE_SIZE, planCandidateBatch, resolvePreflightBackend } from "./candidate-batch-planner.js";

test("preflight keeps explicit prefix backends while legacy choices can accept recommendations", () => {
  assert.equal(resolvePreflightBackend("prefix-replay-single", "gpu"), "prefix-replay-single");
  assert.equal(resolvePreflightBackend("prefix-replay-multicore", "cpu"), "prefix-replay-multicore");
  assert.equal(resolvePreflightBackend("auto", "gpu"), "gpu");
  assert.equal(resolvePreflightBackend("cpu", "gpu"), "gpu");
});

const speedTest = (rate, backend = "cpu") => backend === "gpu"
  ? { cpu: { rate: Math.floor(rate / 2) }, cpuWorkers: 4, gpu: { rate } }
  : { cpu: { rate }, cpuWorkers: 4 };

test("selects the fastest evaluator and batches all five ranges when they fit within thirty minutes", () => {
  const rate = Math.ceil(CANDIDATE_RANGE_SIZE * 1000 / (4 * 60 * 1000));
  const plan = planCandidateBatch({ speedTest: speedTest(rate, "gpu"), configuredMaximum: 10 });
  assert.equal(plan.fastest.backend, "gpu");
  assert.equal(plan.batchSize, 5);
  assert.equal(plan.batchUploadEligible, true);
  assert.ok(plan.estimatedBatchTimeMs <= 30 * 60 * 1000);
});

test("returns only the number of ranges that fit into the half-expiry window", () => {
  const rate = Math.floor(CANDIDATE_RANGE_SIZE * 1000 / (5 * 60 * 60 * 1000));
  const plan = planCandidateBatch({ speedTest: speedTest(rate), configuredMaximum: 10 });
  assert.equal(plan.batchSize, 1);
  assert.equal(plan.batchUploadEligible, false);
  assert.ok(plan.estimatedBatchTimeMs <= plan.leaseSafetyWindowMs);
});

test("limits a lease to the largest batch estimated to finish within thirty minutes", () => {
  const rate = Math.ceil(CANDIDATE_RANGE_SIZE * 1000 / (8 * 60 * 1000));
  const plan = planCandidateBatch({ speedTest: speedTest(rate), configuredMaximum: 10 });
  assert.equal(plan.batchSize, 3);
  assert.equal(plan.batchUploadEligible, true);
  assert.ok(plan.estimatedBatchTimeMs <= plan.batchProcessingWindowMs);
});

test("does not enable delayed batching when one range alone exceeds thirty minutes", () => {
  const rate = Math.floor(CANDIDATE_RANGE_SIZE * 1000 / (45 * 60 * 1000));
  const plan = planCandidateBatch({ speedTest: speedTest(rate), configuredMaximum: 5 });
  assert.equal(plan.batchSize, 1);
  assert.equal(plan.batchUploadEligible, false);
});

test("caps batches to the configured request and remaining run range count", () => {
  const fast = speedTest(CANDIDATE_RANGE_SIZE);
  assert.equal(planCandidateBatch({ speedTest: fast, configuredMaximum: 4 }).batchSize, 4);
  assert.equal(planCandidateBatch({ speedTest: fast, remainingRanges: 3 }).batchSize, 3);
  assert.equal(planCandidateBatch({ speedTest: fast, remainingRanges: 0 }).batchSize, 0);
});

test("caps batches to the time left in the run", () => {
  const rate = Math.ceil(CANDIDATE_RANGE_SIZE * 1000 / (60 * 60 * 1000));
  const plan = planCandidateBatch({ speedTest: speedTest(rate), remainingTimeMs: 2 * 60 * 60 * 1000 });
  assert.equal(plan.batchSize, 1);
  assert.ok(plan.estimatedBatchTimeMs <= plan.remainingTimeMs);
});

test("reports no batch when no evaluator is usable or even one range exceeds limits", () => {
  assert.equal(planCandidateBatch({ speedTest: {} }).batchSize, 0);
  assert.equal(planCandidateBatch({ speedTest: speedTest(1), remainingTimeMs: 1 }).batchSize, 0);
});
