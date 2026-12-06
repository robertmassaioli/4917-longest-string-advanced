import assert from "node:assert/strict";
import test from "node:test";
import { createReadyIntervalHintHandler } from "./ready-interval-hint-handler.ts";

const current = { version: 1 as const, eventId: "ready:event:0", kind: "READY_INTERVAL" as const, readyId: "ready", revision: "0", campaignShard: "campaign#00", readyKey: "00000000000000000000" };
test("READY hints acknowledge only committed consumption or strongly confirmed stale revisions", async () => {
  let consumed = 0;
  const handler = createReadyIntervalHintHandler({ store: { readyHintState: async hint => (hint as any).revision === "0" ? "current" : "stale" },
    consumeCurrent: async () => { consumed++; return "committed"; } });
  const result = await handler({ Records: [
    { messageId: "committed", body: JSON.stringify(current) },
    { messageId: "stale", body: JSON.stringify({ ...current, revision: "2" }) },
    { messageId: "bad", body: "not-json" },
  ] });
  assert.deepEqual(result, { batchItemFailures: [{ itemIdentifier: "bad" }] });
  assert.equal(consumed, 1, "stale records never call the consumer");
});

test("current READY hints stay retryable until assignment commits", async () => {
  const handler = createReadyIntervalHintHandler({ store: { readyHintState: async () => "current" }, consumeCurrent: async () => "retry" });
  assert.deepEqual(await handler({ Records: [{ messageId: "not-committed", body: JSON.stringify(current) }] }),
    { batchItemFailures: [{ itemIdentifier: "not-committed" }] });
});
