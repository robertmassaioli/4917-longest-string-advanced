import assert from "node:assert/strict";
import test from "node:test";
import { measureSettledRanges, type StorageMeasurement } from "../../src/dev/measure-storage.ts";

/**
 * Proposal 046, Q6: the storage measurement runs in CI. A settled range must
 * cost (almost) nothing once compacted, and a range in progress must stay
 * within the per-range figure the storage budget is built on.
 */
const bytesOf = (measurement: StorageMeasurement, table: string) => measurement.tables.find(item => item.name === table)?.bytes ?? 0;
// Lease-request tombstones expire on their own after the retry window, outside compaction.
const withoutLeaseTombstones = (measurement: StorageMeasurement) => measurement.totalBytes - bytesOf(measurement, "lease_request_tombstones");

// Fixed costs cancel out between two run sizes. Both runs exceed 500 ranges so the
// harness's 50 accounts have full ten-entry recent-ranges lists, a per-account cost.
const marginal = (small: StorageMeasurement, large: StorageMeasurement) =>
  (withoutLeaseTombstones(large) - withoutLeaseTombstones(small)) / (large.ranges - small.ranges);

test("a compacted range leaves no per-range rows and adds almost no bytes", () => {
  const small = measureSettledRanges(600, { compact: true }), large = measureSettledRanges(1000, { compact: true });
  for (const table of ["validation_ranges", "validation_jobs", "validation_job_history", "validation_events", "validation_cycles",
    "accepted_submission_tombstones", "accepted_product_decisions", "range_status_marks", "outbox", "jobs", "submission_receipts"])
    assert.equal(large.tables.find(item => item.name === table), undefined, `${table} keeps no rows once ranges are compacted`);
  assert.equal(large.tables.find(item => item.name === "settled_range_intervals")?.rows, 1, "contiguous ranges merge into one interval");
  const bytes = marginal(small, large);
  assert.ok(bytes < 80, `a compacted range should add under 80 bytes; measured ${bytes.toFixed(1)}`);
});

test("a range awaiting compaction stays within the 3 KB the in-progress budget assumes", () => {
  const bytes = marginal(measureSettledRanges(600), measureSettledRanges(1000));
  assert.ok(bytes < 3_000, `a settled range before compaction should cost under 3 KB; measured ${bytes.toFixed(0)} bytes`);
});
