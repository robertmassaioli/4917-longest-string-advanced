import assert from "node:assert/strict";
import test from "node:test";
import { findLocalTimeCandidates, parsePositiveElapsedMinutes, resolveFutureLocalTime, resolveLocalTime } from "./local-time-resolver.js";

test("resolves Sydney local time to the exact UTC instant", () => {
  const result = resolveLocalTime({ localDate: "2026-12-06", localTime: "06:00", timeZone: "Australia/Sydney" });
  assert.equal(result.utc, "2026-12-05T19:00:00.000Z");
  assert.equal(result.chosen.offset, "UTC+11:00");
});

test("rejects a daylight-saving gap", () => {
  assert.deepEqual(findLocalTimeCandidates({ localDate: "2026-10-04", localTime: "02:30", timeZone: "Australia/Sydney" }), []);
  assert.throws(() => resolveLocalTime({ localDate: "2026-10-04", localTime: "02:30", timeZone: "Australia/Sydney" }), /does not exist/);
});

test("requires an explicit offset for a repeated daylight-saving hour", () => {
  const input = { localDate: "2026-04-05", localTime: "02:30", timeZone: "Australia/Sydney" };
  const matches = findLocalTimeCandidates(input);
  assert.deepEqual(matches.map(candidate => candidate.offset), ["UTC+11:00", "UTC+10:00"]);
  assert.equal(resolveLocalTime(input).ambiguous, true);
  assert.equal(resolveLocalTime({ ...input, selectedOffset: 660 }).utc, "2026-04-04T15:30:00.000Z");
  assert.equal(resolveLocalTime({ ...input, selectedOffset: 600 }).utc, "2026-04-04T16:30:00.000Z");
  assert.throws(() => resolveLocalTime({ ...input, selectedOffset: 0 }), /Choose one/);
});

test("rejects malformed, invalid, and past local deadlines", () => {
  assert.throws(() => findLocalTimeCandidates({ localDate: "2026-02-30", localTime: "10:00", timeZone: "UTC" }), /calendar/);
  assert.throws(() => findLocalTimeCandidates({ localDate: "0000-02-28", localTime: "10:00", timeZone: "UTC" }), /valid range/);
  assert.throws(() => findLocalTimeCandidates({ localDate: "2026-12-06", localTime: "24:00", timeZone: "UTC" }), /valid range/);
  assert.throws(() => findLocalTimeCandidates({ localDate: "2026-12-06", localTime: "10:00", timeZone: "Not/AZone" }), /Unknown IANA/);
  assert.throws(() => resolveFutureLocalTime({ localDate: "2026-12-06", localTime: "10:00", timeZone: "UTC" }, Date.parse("2026-12-06T10:00:00Z")), /future/);
});

test("duration accepts only positive whole minutes within safe millisecond range", () => {
  assert.deepEqual(parsePositiveElapsedMinutes("5"), { minutes: 5, durationMs: 300_000 });
  assert.throws(() => parsePositiveElapsedMinutes("0"), /between/);
  assert.throws(() => parsePositiveElapsedMinutes("1.5"), /whole number/);
  assert.throws(() => parsePositiveElapsedMinutes("9007199254740992"), /between/);
});
