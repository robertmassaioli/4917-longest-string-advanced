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

test("merged workers keep the 1,000 lowest ties and count the rest", () => {
  const wide = { ...assignment, length: 16, interval: { startId: "4096", endId: "12288" } };
  // Program IDs that end in a non-zero digit have length 16.
  const ids = (start, count) => Array.from({ length: count }, (_, index) => start + index).filter(id => id % 16).slice(0, 1000);
  const chunk = (start, end, bestScore, winners, tiedPrograms) => ({ chunkInterval: { startId: String(start), endId: String(end) },
    result: { ...partial("0", "1", "1", []).result, outcomes: { halted: String(end - start), cycled: "0", pruned: "0", errors: "0" },
      winnersByLength: { "16": { bestScore, winners: winners.map(id => ({ id: String(id) })), ...(tiedPrograms ? { tiedPrograms } : {}) } } } });
  const merge = (first, second) => mergeUnitResults(wide, [second, first]).winnersByLength["16"];
  const low = ids(4096, 700), high = ids(8192, 1100);

  const tied = merge(chunk(4096, 8192, "50", low), chunk(8192, 12288, "50", high, "3840"));
  assert.equal(tied.tiedPrograms, String(low.length + 3840));
  assert.deepEqual(tied.winners.map(winner => Number(winner.id)), [...low, ...high].slice(0, 1000));

  const beaten = merge(chunk(4096, 8192, "51", low), chunk(8192, 12288, "50", high, "3840"));
  assert.equal(beaten.winners.length, low.length);
  assert.equal("tiedPrograms" in beaten, false, "ties at a beaten score are forgotten");
  assert.throws(() => merge(chunk(4096, 8192, "50", low, "3"), chunk(8192, 12288, "50", high)), /tie count/);
});
