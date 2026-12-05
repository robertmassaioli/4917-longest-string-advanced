import assert from "node:assert/strict";
import {
  DOMAIN_END, decodeProgramId, domainSize, encodeProgramId, joinU64, splitU64,
  validateInterval,
} from "./candidate-range.js";

assert.equal(domainSize(1), 16n);
assert.equal(domainSize(16), DOMAIN_END);
assert.deepEqual(decodeProgramId("0", 3), Array(16).fill(0));
assert.deepEqual(decodeProgramId("291", 3).slice(0, 3), [1, 2, 3]);
assert.equal(encodeProgramId([1, 2, 3], 3), "291");
assert.equal(encodeProgramId(decodeProgramId("18446744073709551615", 16), 16), "18446744073709551615");
assert.deepEqual(validateInterval(16, "18446744073709551614", "18446744073709551616"), {
  start: 18446744073709551614n, end: DOMAIN_END,
});
assert.equal(joinU64(splitU64("4294967296")), "4294967296");
assert.equal(joinU64(splitU64("18446744073709551615")), "18446744073709551615");
assert.throws(() => validateInterval(16, "0", "18446744073709551617"), RangeError);
assert.throws(() => validateInterval(16, "3", "3"), RangeError);
assert.throws(() => decodeProgramId("16", 1), RangeError);
assert.throws(() => decodeProgramId(9007199254740993, 16), TypeError);
assert.throws(() => validateInterval(0, "0", "1"), RangeError);
console.log("browser candidate range checks passed");
