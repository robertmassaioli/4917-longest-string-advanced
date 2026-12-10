# 032: Batched candidate-range submissions

Created: 2026-12-09

## Purpose

Allow a client to upload up to five completed candidate-range submissions in
one HTTP request. Each item remains the same independently meaningful
submission accepted by the single-range endpoint: it has its own submission
ID, assignment, result, authorization checks, idempotency decision, and
adjudication lifecycle. Batching reduces request overhead for clients that
finish multiple ranges before they can upload, without creating a new unit of
validation or credit.

Implementation status: implemented in the browser and local Protobuf API.
Batching does not change the result, lease, account, or adjudication rules.

## Goals

- Accept one through five completed candidate-range submissions in one call.
- Preserve per-item validation and authorization against that item's job and
  lease.
- Preserve existing submission idempotency and 029 adjudication behavior.
- Define deterministic partial-success, duplicate, invalid-item, and retry
  behavior.
- Keep the existing single-submission operation available with unchanged
  semantics.

## Non-goals

- Combining ranges into one result or one job.
- Treating a batch as an atomic validation, credit, or adjudication unit.
- Allowing a batch to contain multiple submissions for the same candidate
  range.
- Increasing the maximum work assigned to an account or changing campaign
  allocation limits.
- Changing Protobuf as the application API encoding proposed in 031.

## Endpoint and payload

Add a versioned batch operation at
`POST /api/v1/runs/{runId}/results:batch`. It accepts one through five items;
the old single-result HTTP route is removed.
The request and any non-empty response use `application/protobuf` under 031.
The route is a transport wrapper; each repeated item contains the ordinary
individual-submission message.

Illustrative Protobuf shape (field numbers are not frozen):

```proto
message SubmitCandidateRangeBatchRequest {
  repeated CandidateRangeSubmission submissions = 1;
}

message CandidateRangeSubmission {
  string submission_id = 1;
  AssignedCandidateRange assignment = 2;
  CandidateRangeResult result = 3;
}

message SubmitCandidateRangeBatchResponse {
  repeated CandidateRangeSubmissionOutcome outcomes = 1;
}

message CandidateRangeSubmissionOutcome {
  string submission_id = 1;
  CandidateRangeSubmissionStatus status = 2;
  string error_code = 3;
  SubmissionReceipt receipt = 4;
}
```

The exact generated types should reuse the single-submit request fields and
receipt/error vocabulary rather than duplicate or weaken their definitions.
The response outcome order matches request order and includes one outcome per
request item. A successful receipt reports the existing state (for example,
received or pending validation); it does not claim that 029 adjudication or
credit has completed.

Example at the decoded-message level:

```text
submissions: [
  { submission_id: "sub-a", assignment: job-a / lease-a / prefix-0000000,
    result: result-a },
  { submission_id: "sub-b", assignment: job-b / lease-b / prefix-0000001,
    result: result-b }
]
```

Each item carries its own assignment and complete result. The route does not
take a shared job, lease, range, evaluator, or campaign field: those may differ
between items and must be checked against each item's authoritative job and
lease record.

## Processing and response semantics

### Partial success is recommended

Process items independently and return a per-item outcome. A well-formed batch
whose common request envelope passes decoding and size checks receives HTTP
`200 OK`, even if one or more items fail. The response makes each item's
accepted, already-recorded, or rejected outcome explicit. Do not roll back a
valid item's durable receipt because a different item is malformed, stale,
unauthorized, or invalid.

This is preferable to atomic all-or-nothing processing because the items
represent independent jobs, leases, and receipts. Atomic behavior would couple
unrelated work, make retries after an ambiguous network failure harder to
reason about, and risk losing valid completed work because one lease expired.
The server must still make each individual item's validation and receipt
commit atomic according to the existing single-submit contract.

Common request failures happen before item processing and use the ordinary
031 `ApiError` response and HTTP status: malformed Protobuf, unsupported media
type/version, an empty request, more than five items, excessive body size, or
failure to authenticate the caller to the endpoint. These failures produce
no item outcomes and no writes.

For an accepted batch envelope, outcome statuses distinguish at least:

- `ACCEPTED`: this item passed submission checks and its receipt was durably
  recorded; subsequent adjudication may still be pending.
- `ALREADY_RECORDED`: the same submission ID and same normalized payload were
  already durably recorded; return the original receipt/state.
- `REJECTED`: the item failed a per-item check. Include a stable error code
  such as `invalid_result`, `job_mismatch`, `lease_expired`,
  `stale_lease_generation`, `not_job_owner`, `job_terminal`, or
  `submission_id_conflict`.

Expected item-level domain failures do not turn the whole HTTP response into an
error. Unexpected infrastructure failure may stop processing and return a
server error; already committed item outcomes remain durable. The client then
retries unresolved items using the same submission IDs and payloads. The
server must not claim that an item failed if its commit outcome is unknown; it
must resolve the durable idempotency record on retry.

## Item validation and authorization

For every item, independently:

1. Authenticate the HTTP caller using the established account or guest
   session.
2. Load the referenced job and verify that it belongs to the caller's
   authorized run/account under existing ownership rules.
3. Verify the assignment's campaign, range, evaluator, job ID, run ID, lease
   generation, token, and expiry against that job's authoritative active or
   completed lease record.
4. Validate the result against that assignment using 029's individual
   validation rules, including full range accounting, winner membership,
   evaluator identity, and result/job/lease identity.
5. Record the receipt and idempotency outcome using the existing single-item
   transaction semantics, then enqueue or resume the ordinary 029 adjudication
   workflow.

The batch envelope grants no authority over sibling items. Possession of one
valid lease does not authorize another job, and a successful item does not
make a sibling item valid. A failure in any step for one item affects only
that item.

## Duplicates and item ordering

- A retry with the same submission ID and the same normalized item payload is
  idempotent and returns `ALREADY_RECORDED` with its original receipt. This
  applies whether retried alone or in a later batch.
- Reuse of a submission ID with a different normalized payload is rejected
  as `submission_id_conflict`; it cannot replace or mutate the original
  receipt.
- A batch is defined to contain different candidate ranges. If two items
  identify the same canonical campaign/range, reject each item in that
  duplicate-range group with `duplicate_range_in_batch`. Rejecting the whole
  group avoids request-order dependence about which worker result is submitted
  first. This does not prohibit the separate primary/replay/tie-break jobs
  required by 029; those jobs are submitted in separate requests if they
  concern the same range.
- If the same submission ID occurs more than once in a batch, reject every
  occurrence as `duplicate_submission_id_in_batch`. The server must not
  silently choose a first or last occurrence.
- Other invalid items are rejected individually. Valid siblings continue
  through their normal checks, subject to infrastructure availability.
- The response preserves input ordering for correlation; clients must use
  `submission_id` as the durable correlation key, not rely on response position
  after retries or client-side filtering.

## Limits and client behavior

- Require between one and five items per call.
- Apply the existing maximum decoded request-body size, and bound aggregate
  repeated winner IDs across the whole request as well as each result's
  existing per-result limits. The batch route allows at most five times the
  configured single-request byte ceiling, preserving a fixed upper bound on
  decoded batch size.
- A client should batch only completed results that it is already entitled to
  submit. It may continue sequential candidate-range execution and accumulate
  completed results while an upload is pending. Batching does not require
  parallel candidate execution, and the client must not start extra work to
  fill a batch.
- A client may send a batch before it reaches five items. The browser's default
  speed plan requests up to five ranges whose sequential estimated processing
  time fits within 30 minutes. It also honors the configured maximum, remaining
  run allowance and time, and the existing half-expiry safety rule. If one
  range alone is estimated to exceed 30 minutes, the browser requests one
  range and uploads that result promptly as a one-item batch.
- A fast browser processes the assignments from one lease response
  sequentially, stores each complete result locally, then sends them together
  once all those assignments finish within 30 minutes. If observed processing
  crosses that window, it uploads completed results and continues with the
  still-active assignments. Every upload, including one item, uses the batch
  operation.
- Flush when the client pauses or stops, or when it must resolve saved uploads
  before leasing new work. Batching must not delay a result beyond its existing
  lease submission deadline.
- Following a timeout or lost connection, retry items whose outcomes were not
  observed with the same submission IDs and unchanged payloads. Do not create
  new submission IDs for retries. Items already durably accepted return their
  original receipt; rejected items require correction or re-assignment under
  existing rules, not blind payload mutation under the same ID.
- Account limits continue to count assigned candidate ranges/jobs under the
  existing policy, not HTTP calls or number of batch envelopes. A batch does
  not bypass an account's range allowance or cause one accepted receipt to
  consume a sibling item's allowance.

## Lease expiry and stale work

Lease validity is evaluated independently at the server for each item. A
submission received before that item's lease expires may complete validation
and durable receipt recording after the wall-clock expiry, consistent with
the existing single-submit contract. An item first received after expiry is
rejected as `lease_expired`; an old generation after reassignment is rejected
as `stale_lease_generation`. A valid sibling item remains eligible even if
another item's lease is expired or stale.

## Implemented local behavior

The browser uses only `POST /api/v1/runs/{runId}/results:batch` to submit
results. The request accepts one through five completed items; a single result
is sent as a one-item batch. The former single-result HTTP route is removed.
The route validates each item independently and returns an
ordered per-item outcome with a durable receipt for accepted or already-recorded
items. Expected item errors do not roll back successful siblings. The browser
retries saved items with their original submission IDs, and only removes items
whose receipts match the saved payloads.

The Protobuf source is `shared/proto/longest_string/v1/runs.proto`. Generated
JavaScript remains a build artifact; run `npm --prefix shared run generate`
before building or testing code that imports generated messages.

The run configuration includes a saved, off-by-default “Send results
immediately” option for testing. When enabled, each finished range is sent as
its own one-item batch while the client continues processing any other ranges
already assigned. This setting changes upload timing only; it does not change
the batch endpoint or assignment limits. When disabled, the client may batch
assigned results when the speed plan predicts completion within 30 minutes.

Batching does not extend, renew, or reserve leases, and the client should not
wait for a full batch if doing so risks expiry. A stale, cancelled, superseded,
or terminal job cannot be revived by including it beside a current job.
Expired assignments continue through 029's expiry count, reassignment, and
review policy; a rejected late submission is not an adjudication vote and
does not change that policy.

## Compatibility with 029 and 031

Proposal 029 remains authoritative for individual validation, trusted-worker
handling, replay/tie-break creation, canonical comparison, credit, cleanup,
and review. Each accepted batch item enters exactly the same per-job receipt
and adjudication path as an individual submission. Do not compare results
across different items merely because they share an HTTP request. When 029
requires independent validation for the same range, those submissions remain
separate jobs and separately authorized submissions.

Proposal 031 remains authoritative for Protobuf binary transport, versioned
API paths, `ApiError`, generated schema practices, decode/body limits, and
semantic normalization. Add a batch request and response message to the same
versioned schema tree. The repeated items reuse the individual-submission
message, and Protobuf repeated ordering is used only to preserve request and
response correlation; it is not used for result equality, authorization, or
idempotency. Reject unsupported versions/media types as 031 specifies.

There is no single-item result route. The batch route handles one-item requests
through the same per-item validation and receipt path as larger batches.

## Open questions

### Q1. What aggregate transport limits should bound five large results?

The item count is small, but complete tied-winner sets can vary greatly in
size. The concrete decoded-byte and aggregate repeated-field ceilings need to
fit the result sizes measured by 031 without permitting a fivefold memory
spike.

- **A — Use the existing single-request body limit and additionally cap
  aggregate winners at five times the single-result cap.** Simple and
  predictable; may permit a large batch near the server memory limit.
- **B — Keep the body limit and cap the aggregate winner count at the existing
  single-result cap.** Bounds aggregate decoding close to today's maximum;
  clients with five individually large results may need smaller batches.
- **C — Choose a separately measured batch byte and winner cap.** Best fit to
  measured server/browser constraints, but requires workload measurement
  before implementation.

**Recommendation: C.** Measure representative and worst-case valid tied
winner payloads and choose explicit encoded-byte, decoded-byte, and aggregate
winner limits before the batch endpoint ships. Keep the five-item maximum
regardless of those measurements.

## Acceptance criteria

- The API accepts up to five completed submissions and returns one correlated
  outcome per input item.
- Each item is independently validated, authorized against its own job and
  lease, durably idempotent, and handed to the existing adjudication path.
- A per-item invalid, unauthorized, duplicate, expired, or stale submission
  does not discard a valid sibling receipt.
- Same-ID/same-payload retries return the original receipt; same-ID/different-
  payload retries cannot mutate it.
- Duplicate submission IDs and duplicate candidate ranges within a batch have
  deterministic, order-independent outcomes.
- Batch retries after ambiguous network failure are safe with unchanged item
  IDs and payloads, including when some siblings were already committed.
- Account range limits, sequential execution behavior, lease expiry, stale
  generation fencing, and 029 adjudication remain unchanged.
- The request and response follow 031 Protobuf transport and size/field
  validation rules. Only the batch endpoint is available for result submission.

## Out of scope

- Selecting the final numeric body and aggregate-winner ceilings before
  representative payload measurements.
- Changing the worker trust or account-level concurrent job policy.
- Streaming uploads, compression policy, or a general bulk API for other
  message types.
- Client implementation and server implementation.
