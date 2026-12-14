import assert from "node:assert/strict";
import test from "node:test";
import { assignmentFromWire, assignmentToWire, createRunApi } from "./run-api.js";
import { ConfigurationResponse, runsProtobuf } from "./protobuf-api.js";

test("run API maps a seven-nibble assignment to its complete nine-nibble suffix interval", () => {
  const assignment = assignmentFromWire({ prefix: "123abcd", jobId: "job", campaignId: "campaign" });
  assert.equal(assignment.length, 16);
  assert.equal(assignment.prefix, "123abcd");
  assert.equal(BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId), 68_719_476_736n);
  assert.deepEqual(assignmentToWire(assignment), { jobId: "job", campaignId: "campaign", prefix: "123abcd" });
});

test("run API rejects malformed prefixes and partial or misaligned assignments", () => {
  assert.throws(() => assignmentFromWire({ prefix: "nothex!" }), /invalid seven-nibble/);
  assert.throws(() => assignmentToWire({ length: 16, interval: { startId: "1", endId: "2" } }), /complete seven-nibble/);
});

test("run API loads reservation constraints as protobuf and memoizes the response", async () => {
  let requests = 0;
  const message = new ConfigurationResponse().setMaxLeaseDurationMs("123000").setMaxOutstandingUnits(7).setMaxOutstandingCandidates("99");
  const api = createRunApi({ fetchImpl: async () => { requests++; return new Response(message.serializeBinary(), {
    status: 200, headers: { "content-type": "application/protobuf" },
  }); } });
  assert.deepEqual(await api.reservationConfig(), { maxLeaseDurationMs: 123_000, maxOutstandingUnits: 7, maxOutstandingCandidates: "99" });
  await api.reservationConfig();
  assert.equal(requests, 1);
});

test("run API decodes a lease response into the controller's assignment model", async () => {
  const P = runsProtobuf;
  const assignment = new P.AssignedCandidateRange().setJobId("job").setCampaignId("campaign").setPrefix("0000001")
    .setLease(new P.LeaseMetadata().setGeneration("2").setToken("secret").setExpiresAtMs(String(Date.now() + 60_000)))
    .setEvaluator(new P.EvaluatorIdentity().setSemanticsRevision("v1").setBuildId("build"));
  const lease = new P.LeaseCandidateRangesResponse().setOutcome(P.LeaseOutcome.LEASE_OUTCOME_LEASED).setAssignmentsList([assignment]);
  const api = createRunApi({ fetchImpl: async () => new Response(lease.serializeBinary(), {
    status: 200, headers: { "content-type": "application/protobuf" },
  }) });
  const result = await api.request("/api/v1/campaigns/campaign/leases", { requestedRanges: 1, requestId: "request" });
  assert.equal(result.status, "leased");
  assert.equal(result.assignments[0].prefix, "0000001");
  assert.equal(result.assignments[0].interval.endId, "137438953472");
  assert.equal(result.assignments[0].lease.generation, "2");
});
