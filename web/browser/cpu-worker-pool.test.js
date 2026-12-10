import assert from "node:assert/strict";
import test from "node:test";
import { mergeUnitResults, partitionCandidateInterval, resolveCpuWorkerCount } from "./cpu-worker-pool.js";

test("Auto worker count uses the conservative hardwareConcurrency rule and is capped", () => {
  assert.equal(resolveCpuWorkerCount("auto", 8), 6);
  assert.equal(resolveCpuWorkerCount("auto", 2), 1);
  assert.equal(resolveCpuWorkerCount("auto", 1), 1);
  assert.equal(resolveCpuWorkerCount("auto", null), 1);
  assert.equal(resolveCpuWorkerCount("auto", 64), 8);
  assert.equal(resolveCpuWorkerCount("3", 2), 3, "an explicit worker setting is honored");
});

test("candidate intervals partition exactly with uneven sizes and wide IDs", () => {
  const chunks = partitionCandidateInterval("18446744073709551610", "18446744073709551616", 4);
  assert.deepEqual(chunks, [
    { startId: "18446744073709551610", endId: "18446744073709551612" },
    { startId: "18446744073709551612", endId: "18446744073709551614" },
    { startId: "18446744073709551614", endId: "18446744073709551615" },
    { startId: "18446744073709551615", endId: "18446744073709551616" },
  ]);
  assert.deepEqual(partitionCandidateInterval("10", "12", 8), [
    { startId: "10", endId: "11" }, { startId: "11", endId: "12" },
  ]);
  assert.throws(() => partitionCandidateInterval("4", "4", 2), /interval/);
});

const assignment = {
  jobId: "job", campaignId: "campaign", runId: "run", length: 2,
  interval: { startId: "100", endId: "104" }, lease: { generation: "3" },
  evaluator: { semanticsRevision: "v1", buildId: "test" },
};
function partial(startId, endId, bestScore, winners, halted = Number(BigInt(endId) - BigInt(startId))) {
  return { chunkInterval: { startId, endId }, result: {
    protocolVersion: 3, kind: "unit-result", jobId: "job", campaignId: "campaign", runId: "run",
    leaseGeneration: "3", evaluator: assignment.evaluator,
    outcomes: { halted: String(halted), cycled: "0", pruned: "0", errors: "0" },
    winnersByLength: winners.length ? { "2": { bestScore, winners: winners.map(id => ({ id })) } } : {},
  } };
}

test("partial summaries merge exact totals and sorted tied winners", () => {
  const merged = mergeUnitResults(assignment, [
    partial("102", "104", "8", ["103"]), partial("100", "102", "8", ["101"]),
  ]);
  assert.equal("interval" in merged, false);
  assert.deepEqual(merged.outcomes, { halted: "4", cycled: "0", pruned: "0", errors: "0" });
  assert.deepEqual(merged.winnersByLength, { "2": { bestScore: "8", winners: [{ id: "101" }, { id: "103" }] } });
});

test("partial summaries reject gaps, overlaps, and incomplete assignment coverage", () => {
  assert.throws(() => mergeUnitResults(assignment, [partial("100", "101", "1", ["100"]),
    partial("102", "104", "1", ["102"])]), /gap\/overlap/);
  assert.throws(() => mergeUnitResults(assignment, [partial("100", "103", "1", ["100"]),
    partial("102", "104", "1", ["102"])]), /gap\/overlap/);
  assert.throws(() => mergeUnitResults(assignment, [partial("100", "103", "1", ["100"])]), /complete assignment/);
});
