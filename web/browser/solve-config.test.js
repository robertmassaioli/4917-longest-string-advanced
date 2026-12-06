import assert from "node:assert/strict";
import test from "node:test";
import { buildRunStopCondition, parsePositiveWholeNumber } from "./solve-config.js";

test("all Solve stop modes map to their exact server stop condition", () => {
  assert.deepEqual(buildRunStopCondition("count"), { kind: "count" });
  assert.deepEqual(buildRunStopCondition("duration", { durationMs: 120_000 }),
    { kind: "duration", durationMs: 120_000 });
  assert.deepEqual(buildRunStopCondition("deadline", { deadlineAt: "2030-12-06T19:00:00.000Z" }),
    { kind: "deadline", deadlineAt: "2030-12-06T19:00:00.000Z" });
  assert.deepEqual(buildRunStopCondition("manual"), { kind: "manual" });
});

test("candidate allowances accept exact positive integers up to the campaign domain", () => {
  assert.equal(parsePositiveWholeNumber(" 256 ", 256n, "Candidate allowance"), 256n);
  assert.equal(parsePositiveWholeNumber("18446744073709551616", 1n << 64n, "Candidate allowance"), 1n << 64n);
});

test("candidate allowances reject zero, negatives, fractions, and values above the campaign domain", () => {
  for (const value of ["0", "-1", "1.5", "257", "not a number"]) {
    assert.throws(() => parsePositiveWholeNumber(value, 256n, "Candidate allowance"), /Candidate allowance/);
  }
});

test("timed stop modes reject missing or invalid boundaries", () => {
  assert.throws(() => buildRunStopCondition("duration", { durationMs: 0 }), /Duration/);
  assert.throws(() => buildRunStopCondition("duration", { durationMs: 1.5 }), /Duration/);
  assert.throws(() => buildRunStopCondition("deadline"), /Deadline/);
  assert.throws(() => buildRunStopCondition("unknown"), /supported run mode/);
});
