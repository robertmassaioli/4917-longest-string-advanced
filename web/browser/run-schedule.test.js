import assert from "node:assert/strict";
import test from "node:test";
import { isWithinLocalSchedule } from "./run-schedule.js";

test("weekly schedule includes its start and excludes its end time", () => {
  const schedule = { weekdays: ["mon"], startTime: "09:00", endTime: "17:00" };
  assert.equal(isWithinLocalSchedule(new Date(2026, 11, 7, 9, 0), schedule), true);
  assert.equal(isWithinLocalSchedule(new Date(2026, 11, 7, 16, 59), schedule), true);
  assert.equal(isWithinLocalSchedule(new Date(2026, 11, 7, 17, 0), schedule), false);
  assert.equal(isWithinLocalSchedule(new Date(2026, 11, 8, 10, 0), schedule), false);
});

test("overnight schedule attributes after-midnight time to the previous selected day", () => {
  const schedule = { weekdays: ["mon"], startTime: "22:00", endTime: "02:00" };
  assert.equal(isWithinLocalSchedule(new Date(2026, 11, 7, 23, 0), schedule), true);
  assert.equal(isWithinLocalSchedule(new Date(2026, 11, 8, 1, 30), schedule), true);
  assert.equal(isWithinLocalSchedule(new Date(2026, 11, 8, 2, 0), schedule), false);
});

test("weekly windows are evaluated in the saved IANA time zone", () => {
  const schedule = { weekdays: ["mon"], startTime: "09:00", endTime: "17:00", timeZone: "Australia/Sydney" };
  assert.equal(isWithinLocalSchedule(new Date("2026-12-06T22:00:00.000Z"), schedule), true);
  assert.equal(isWithinLocalSchedule(new Date("2026-12-06T21:59:00.000Z"), schedule), false);
});

test("invalid or empty schedules never start work", () => {
  const now = new Date(2026, 11, 7, 10, 0);
  assert.equal(isWithinLocalSchedule(now, { weekdays: [], startTime: "09:00", endTime: "17:00" }), false);
  assert.equal(isWithinLocalSchedule(now, { weekdays: ["mon"], startTime: "09:00", endTime: "09:00" }), false);
  assert.equal(isWithinLocalSchedule(now, { weekdays: ["mon"], startTime: "bad", endTime: "17:00" }), false);
});
