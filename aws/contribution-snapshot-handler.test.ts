import assert from "node:assert/strict";
import test from "node:test";
import { contributionSnapshotTablesFromEnvironment, createContributionSnapshotHandler } from "./contribution-snapshot-handler.ts";

test("scheduled refresh performs exactly one bounded refresh per invocation", async () => {
  const calls: unknown[] = [];
  const handler = createContributionSnapshotHandler({
    contributions: { refreshSnapshot: async options => {
      calls.push(options);
      return { refreshedAtMs: 123, rows: [] };
    } } as any,
    clock: () => 123,
  });
  assert.deepEqual(await handler(), { refreshedAtMs: 123, rowCount: 0 });
  assert.deepEqual(calls, [{ nowMs: 123, limit: 100 }]);
});

test("scheduled refresh requires all contribution table names", () => {
  assert.throws(() => contributionSnapshotTablesFromEnvironment({}), /CONTRIBUTION_LEDGER_TABLE/);
  assert.deepEqual(contributionSnapshotTablesFromEnvironment({
    CONTRIBUTION_LEDGER_TABLE: "ledger", CONTRIBUTION_ALIASES_TABLE: "aliases",
    CONTRIBUTION_IDENTITY_LINKS_TABLE: "links", CONTRIBUTION_SUPPRESSED_TABLE: "suppressed",
    CONTRIBUTION_SNAPSHOTS_TABLE: "snapshots", CONTRIBUTION_SNAPSHOT_BUILD_TABLE: "build",
  }), { ledger: "ledger", aliases: "aliases", identityLinks: "links", suppressed: "suppressed", snapshots: "snapshots", snapshotBuild: "build" });
});
