import assert from "node:assert/strict";
import test from "node:test";
import { formatFullRangeEstimate } from "./range-estimate.js";

test("estimates a complete nine-nibble range from the measured device rate", () => {
  assert.equal(formatFullRangeEstimate(2_450_000), "~7h 47m");
  assert.equal(formatFullRangeEstimate(182_400), "~4d 8h");
});

test("does not claim an estimate when a backend has no measured rate", () => {
  assert.equal(formatFullRangeEstimate(0), "Unavailable");
  assert.equal(formatFullRangeEstimate(undefined), "Unavailable");
});
