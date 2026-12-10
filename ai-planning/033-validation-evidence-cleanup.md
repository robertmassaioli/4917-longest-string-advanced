# 033: Validation evidence cleanup in the running service

Created: 2026-12-10

## Purpose

Define how the running service automatically removes completed operational job
records and raw validation evidence after candidate-range adjudication and
dependent ingestion have finished. The current service exposes cleanup as an
operation, but nothing schedules it. This proposal adds a durable, restart-safe
cleanup worker to the service lifecycle.

## Recommendation

Run a periodic cleanup worker inside the service process. It should discover
eligible candidate ranges from durable database state, preserve the minimum
compact range decision/provenance needed by product reads and accounting, then
delete completed operational job rows, their raw receipts, and dependent
per-job payload rows in small transactions. Keep the candidate-range record,
compact outcome, accepted-account attribution, current credited state, and
required reliability/decision evidence. The worker must not keep full job rows
merely as an audit log.

Use a configurable interval with a conservative default such as one minute,
and process a bounded batch (for example, 100 ranges) per tick. The interval
and batch size affect cleanup latency and database load, not correctness.

## Current behavior and gap

The candidate-range validation service has a cleanup operation and a bounded
`cleanupEligible(limit)` batch operation. It persists ingestion completion,
checks that a range is terminal (`accepted` or `rejected`) and has no queued,
assigned, or submitted job, then clears raw findings. It does not delete the
completed job rows, submission receipts, or dependent operational rows, and
acceptance does not schedule cleanup automatically.

The legacy single-range `cleanup(rangeId, ingestionComplete)` entry point still
accepts an ingestion flag from its caller. The bounded batch operation instead
discovers work from persisted ingestion state, so it can resume after a process
restart. The production worker must use that durable discovery path rather than
rely on a request handler or an in-memory callback.

## Scope and invariants

- Automatically delete completed operational job rows and raw evidence for
  accepted and rejected terminal ranges after all dependent ingestion has
  completed.
- Before deletion, preserve one compact range-level outcome with the campaign
  and range identity, terminal decision/cycle, evaluator version, accepted
  account attribution and credited amounts, required winner summary, and the
  minimum assurance/reliability provenance required by Proposal 029. Do not
  retain a full job row or receipt as a substitute for this summary.
- Delete dependent raw receipts, per-job reports, and operational links in a
  foreign-key-safe order. Remove or redirect every product read path that
  currently depends on those rows before enabling deletion.
- Keep evidence while validation or administrative review is unresolved.
- Keep evidence for an already-active verifier until it submits or its lease
  expires and the resulting queue work is resolved.
- A submission accepted before its assignment expiry has no further expiry
  deadline; cleanup waits for adjudication and ingestion, not a validation
  timeout.
- A range restarted after an administrator rejects all results is not terminal
  and must not be cleaned up as a completed range.
- Cleanup must not change adjudication, account reliability, contribution
  credit, or candidate-range allocation.
- Repeating cleanup must be safe and must not delete or duplicate compact
  decision records.

## Durable eligibility state

Cleanup eligibility must be queryable after the process restarts. Persist the
ingestion lifecycle outcome in the database instead of passing an ephemeral
`ingestionComplete` boolean to the worker. The implementation may use an
explicit ingestion state on the range or an existing durable ingestion record,
but it must be transactionally associated with the candidate range.

A range is eligible only when all of these are true:

1. Its adjudication state is terminal: accepted or closed/rejected.
2. Its dependent ingestion state is complete, including any durable writes
   that must be reflected in contribution or campaign summaries.
3. No job is queued, assigned, or awaiting submission for the range. An
   accepted trusted result may coexist with a verifier already in progress;
   that job blocks cleanup until it submits or expires and the range has no
   further dependent work.
4. The range is not under administrative review and has not been restarted
   into a new validation cycle.

The eligibility check, compact-summary upsert, and operational-row deletion
should run in one database transaction. If another operation changes relevant
state concurrently, the transaction must recheck eligibility before deleting
anything. The summary write and deletion must be idempotent: a retry cannot
duplicate account credit or lose the terminal decision.

## Worker lifecycle

1. Start the cleanup loop with the service after database migrations and
   required tables are ready. Do not run it during migration or against a
   partially initialized database.
2. On each tick, query a bounded batch of eligible ranges in a stable order.
   Use an index or equivalent query support for terminal state, ingestion
   completion, and pending job state as production volume requires.
3. For each range, recheck eligibility inside a transaction; upsert or verify
   its compact terminal summary; then delete the completed job rows, receipts,
   and dependent operational payloads. Leave the range identity, compact
   decision, accepted-account credit attribution, and required reliability
   provenance intact.
4. Commit each range or small batch independently. A failure must roll back
   that unit, log the range identifier and error, and allow a later tick to
   retry it. One bad range must not block the rest of the batch.
5. Stop the loop during graceful service shutdown. A process crash requires
   no recovery procedure: the next instance rediscovers eligible ranges.

If the production deployment runs multiple service instances against the same
database, the worker may run on each instance only if database transactions
make the operation safely idempotent. If storage or deployment constraints do
not support that, elect one cleanup leader or run a dedicated scheduler using
the same service operation. Do not depend on an external scheduler directly
editing database rows.

## Observability and operations

Record structured counters for ranges examined, ranges cleaned, job rows and
raw evidence items deleted, skipped ranges by eligibility reason, and failures.
Log cleanup errors with range IDs but avoid logging raw submissions. Expose
the age and count of eligible-but-not-cleaned ranges so operators can detect a
stalled worker. The worker should continue after an individual failure and
surface repeated failures through the service's normal alerting path.

Provide configuration for the interval and batch size, validate their bounds
at startup, and document how to disable the worker for controlled maintenance.
Disabling it must retain data safely and must not change validation outcomes.

## Testing requirements

- A terminal, ingestion-complete range with no pending jobs has its compact
  summary preserved and completed job/receipt rows deleted by a worker tick.
- Accepted ranges with a queued, assigned, or submitted verifier retain all
  job and receipt evidence until that work resolves.
- A range in review, a nonterminal range, or a restarted range is not cleaned.
- Incomplete ingestion prevents cleanup; marking ingestion complete allows a
  later tick to clean it without a new submission.
- Repeated ticks do not duplicate compact decision records, alter credit or
  reliability, or fail if the operational rows have already been deleted.
- A failure midway through processing leaves the failed unit retryable and
  does not prevent unrelated eligible ranges from being cleaned.
- Restarting the service discovers and cleans work that was eligible before
  shutdown.
- Concurrent worker ticks do not corrupt or double-apply any state.

These should be service-level tests using SQLite and a controllable clock or
worker tick, without requiring an HTTP server.

## Non-goals

- Deleting candidate-range identity, compact terminal decisions, accepted
  account attribution, current credit state, or the minimum provenance needed
  to explain the result.
- Changing the accepted-result, replay, tie-break, review, credit, or expiry
  rules in proposal 029.
- Setting a fixed post-adjudication retention window; proposal 029 says raw
  evidence can be removed once adjudication and dependent ingestion finish.
- Having an external cron process manipulate the database independently of
  the service's validation and ingestion rules.

## Decision requested

Adopt an in-process periodic worker that uses durable ingestion state to find
eligible terminal ranges, persist/verify compact range history, and
transactionally delete completed operational job and receipt rows. Retain
compact range decisions and required account credit/provenance, not full job
records. If production later requires a separate scheduler, it should invoke
the same service-owned cleanup operation and preserve the same transactional
eligibility checks.
