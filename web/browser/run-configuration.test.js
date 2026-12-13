import assert from "node:assert/strict";
import test from "node:test";
import { buildRunConfiguration } from "./run-configuration.js";

const campaign = { campaignId: "longest-program-search", length: 16 };
const base = { mode: "manual", allowance: "100", backend: "auto", cpuWorkers: "auto", intensity: "balanced" };

test("builds manual and count run configurations with the fixed full-range size", () => {
  assert.deepEqual(buildRunConfiguration({ campaign, values: base }), {
    campaignId: campaign.campaignId, length: 16, backend: "auto", cpuWorkers: "auto", intensity: "balanced",
    mode: "manual", allowance: "100", unitSize: "68719476736",
  });
  assert.equal(buildRunConfiguration({ campaign, values: { ...base, mode: "count", count: "12" } }).allowance, "12");
});

test("validates schedule settings and preserves selected local-time zone", () => {
  const config = buildRunConfiguration({ campaign, localTimeZone: "Australia/Sydney", values: { ...base,
    mode: "schedule", scheduleWeekdays: ["mon", "fri"], scheduleStart: "08:30", scheduleEnd: "16:00" } });
  assert.deepEqual(config.schedule, { weekdays: ["mon", "fri"], startTime: "08:30", endTime: "16:00", timeZone: "Australia/Sydney" });
  assert.throws(() => buildRunConfiguration({ campaign, values: { ...base, mode: "schedule",
    scheduleWeekdays: [], scheduleStart: "08:30", scheduleEnd: "08:30" } }), /Select at least one day/);
});

test("duration uses injected clocks and validates whole positive values", () => {
  const config = buildRunConfiguration({ campaign, nowEpochMs: 1_800_000_000_000, nowMonoMs: 50,
    values: { ...base, mode: "duration", durationValue: "2", durationUnit: "hours" } });
  assert.equal(config.durationMs, 7_200_000);
  assert.equal(config.localDeadlineMono, 7_200_050);
  assert.equal(Date.parse(config.clientDeadlineAt), 1_800_007_200_000);
  assert.throws(() => buildRunConfiguration({ campaign, values: { ...base, mode: "duration", durationValue: "1.5", durationUnit: "hours" } }), /Duration/);
});

test("deadline requires an unambiguous future instant and preserves its chosen offset", () => {
  const config = buildRunConfiguration({ campaign, nowEpochMs: Date.parse("2030-01-01T00:00:00Z"), nowMonoMs: 10,
    values: { ...base, mode: "deadline", deadlineDate: "2030-01-01", deadlineTime: "12:00",
      deadlineTimeZone: "Australia/Sydney" } });
  assert.equal(config.deadlineAt, "2030-01-01T01:00:00.000Z");
  assert.equal(config.localDeadlineMono, 3_600_010);
  assert.throws(() => buildRunConfiguration({ campaign, nowEpochMs: Date.parse("2026-10-03T00:00:00Z"),
    values: { ...base, mode: "deadline", deadlineDate: "2026-10-04", deadlineTime: "02:30",
      deadlineTimeZone: "Australia/Sydney" } }), /does not exist|future/);
});
