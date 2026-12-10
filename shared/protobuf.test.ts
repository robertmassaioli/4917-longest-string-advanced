import assert from "node:assert/strict";
import test from "node:test";
import Protobuf from "./generated/proto/longest_string/v1/transport_pb.js";
import Runs from "./generated/proto/longest_string/v1/runs_pb.js";

test("generated configuration messages preserve the full uint64 range as decimal strings", () => {
  const maxUint64 = "18446744073709551615";
  const config = new Protobuf.ConfigurationResponse()
    .setMaxLeaseDurationMs(maxUint64)
    .setMaxOutstandingUnits(10)
    .setMaxOutstandingCandidates(maxUint64);
  const decoded = Protobuf.ConfigurationResponse.deserializeBinary(config.serializeBinary()).toObject();
  assert.equal(decoded.maxLeaseDurationMs, maxUint64);
  assert.equal(decoded.maxOutstandingCandidates, maxUint64);
  assert.equal(decoded.maxOutstandingUnits, 10);
});

test("campaign list round trips generated evaluator metadata", () => {
  const campaign = new Protobuf.Campaign()
    .setCampaignId("campaign-a").setLength(16)
    .setEvaluator(new Protobuf.Evaluator().setSemanticsRevision("sem-v1").setBuildId("build-a"));
  const campaigns = new Protobuf.CampaignListResponse();
  campaigns.addItems(campaign);
  const decoded = Protobuf.CampaignListResponse.deserializeBinary(campaigns.serializeBinary()).toObject();
  assert.deepEqual(decoded.itemsList, [{ campaignId: "campaign-a", length: 16,
    evaluator: { semanticsRevision: "sem-v1", buildId: "build-a" } }]);
});

test("account campaign lease transport uses account-scoped request IDs and prefix-only assignments", () => {
  const request = new Runs.LeaseCandidateRangesRequest().setRequestedRanges(10).setRequestId("request-a");
  const decodedRequest = Runs.LeaseCandidateRangesRequest.deserializeBinary(request.serializeBinary()).toObject();
  assert.deepEqual(decodedRequest, { requestedRanges: 10, requestId: "request-a" });

  const assignment = new Runs.AssignedCandidateRange().setJobId("job-id").setCampaignId("campaign-a")
    .setPrefix("000000a")
    .setLease(new Runs.LeaseMetadata().setGeneration("18446744073709551615").setToken("opaque")
      .setExpiresAtMs("1900000000000"));
  const decodedAssignment = Runs.AssignedCandidateRange.deserializeBinary(assignment.serializeBinary()).toObject();
  assert.equal(decodedAssignment.prefix, "000000a");
  assert.equal(decodedAssignment.lease.generation, "18446744073709551615");
  assert.equal("interval" in decodedAssignment, false);
  assert.equal("length" in decodedAssignment, false);
});

test("batch submission messages round trip independent items and partial outcomes", () => {
  const request = new Runs.SubmitCandidateRangeBatchRequest().setSubmissionsList([
    new Runs.SubmitCandidateRangeRequest().setSubmissionId("sub-a"),
    new Runs.SubmitCandidateRangeRequest().setSubmissionId("sub-b"),
  ]);
  const decodedRequest = Runs.SubmitCandidateRangeBatchRequest.deserializeBinary(request.serializeBinary()).toObject();
  assert.deepEqual(decodedRequest.submissionsList.map(item => item.submissionId), ["sub-a", "sub-b"]);

  const response = new Runs.SubmitCandidateRangeBatchResponse().setOutcomesList([
    new Runs.CandidateRangeSubmissionOutcome().setSubmissionId("sub-a")
      .setStatus(Runs.BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_ACCEPTED),
    new Runs.CandidateRangeSubmissionOutcome().setSubmissionId("sub-b")
      .setStatus(Runs.BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED).setErrorCode("lease_expired"),
  ]);
  const decodedResponse = Runs.SubmitCandidateRangeBatchResponse.deserializeBinary(response.serializeBinary()).toObject();
  assert.deepEqual(decodedResponse.outcomesList.map(item => [item.submissionId, item.status, item.errorCode]), [
    ["sub-a", Runs.BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_ACCEPTED, ""],
    ["sub-b", Runs.BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED, "lease_expired"],
  ]);
});
