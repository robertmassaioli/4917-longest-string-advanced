# 033: Validation evidence cleanup in the running service

Created: 2026-12-10

## Purpose

Define how the running service automatically removes raw validation evidence
after candidate-range adjudication and dependent ingestion have finished. The
current service exposes cleanup as an operation, but nothing schedules it. This
proposal adds a durable, restart-safe cleanup worker to the service lifecycle.

## Recommendation

Run a periodic cleanup worker inside the service process. It should discover
eligible candidate ranges from durable database state, clear raw evidence in
small transactions, and safely retry work after interruption. Keep compact
validation job records, range outcomes, credit records, and decision evidence;
this worker removes raw evidence only. Any later policy to delete compact job
records should be a separate decision with explicit retention and audit rules.

Use a configurable interval with a conservative default such as one minute,
and process a bounded batch (for example, 100 ranges) per tick. The interval
and batch size affect cleanup latency and database load, not correctness.

## Current behavior and gap

The candidate-range validation service has a `cleanup(rangeId,
ingestionComplete)` operation. It returns without changing data unless the
caller says ingestion is complete, the range is terminal (`accepted` or
`rejected`), and no job for the range is queued, assigned, or submitted. When
eligible, it clears each job's `raw_present` flag. The operation does not
delete the compact job rows, and acceptance does not call it automatically.

The `ingestionComplete` argument is supplied by the caller and is not itself
durable cleanup work. A process restart or missing call can therefore leave
eligible raw evidence indefinitely. Production cleanup must discover work
from persisted state rather than rely on an in-memory callback or a one-time
request handler.

## Scope and invariants

- Automatically clean raw evidence for both accepted and rejected terminal
  ranges after all dependent ingestion has completed.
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

The eligibility check and evidence deletion should run in one database
transaction. If another operation changes relevant state concurrently, the
transaction must recheck the conditions before clearing evidence.

## Worker lifecycle

1. Start the cleanup loop with the service after database migrations and
   required tables are ready. Do not run it during migration or against a
   partially initialized database.
2. On each tick, query a bounded batch of eligible ranges in a stable order.
   Use an index or equivalent query support for terminal state, ingestion
   completion, and pending job state as production volume requires.
3. For each range, recheck eligibility inside a transaction and clear only
   raw evidence still marked present. Leave job IDs, job states, findings or
   canonical summaries, credit flags, reliability events, and range history
   intact.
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

Record structured counters for ranges examined, ranges cleaned, raw evidence
items cleared, skipped ranges by eligibility reason, and failures. Log cleanup
errors with range IDs but avoid logging raw submissions. Expose the age and
count of eligible-but-not-cleaned ranges so operators can detect a stalled
worker. The worker should continue after an individual failure and surface
repeated failures through the service's normal alerting path.

Provide configuration for the interval and batch size, validate their bounds
at startup, and document how to disable the worker for controlled maintenance.
Disabling it must retain data safely and must not change validation outcomes.

## Testing requirements

- A terminal, ingestion-complete range with no pending jobs has raw evidence
  cleared by a worker tick.
- Accepted ranges with a queued, assigned, or submitted verifier retain raw
  evidence until that work resolves.
- A range in review, a nonterminal range, or a restarted range is not cleaned.
- Incomplete ingestion prevents cleanup; marking ingestion complete allows a
  later tick to clean it without a new submission.
- Repeated ticks do not alter compact decision records, credit, reliability,
  or already-cleared evidence.
- A failure midway through processing leaves the failed unit retryable and
  does not prevent unrelated eligible ranges from being cleaned.
- Restarting the service discovers and cleans work that was eligible before
  shutdown.
- Concurrent worker ticks do not corrupt or double-apply any state.

These should be service-level tests using SQLite and a controllable clock or
worker tick, without requiring an HTTP server.

## Non-goals

- Deleting compact validation job rows or range decision history.
- Changing the accepted-result, replay, tie-break, review, credit, or expiry
  rules in proposal 029.
- Setting a fixed post-adjudication retention window; proposal 029 says raw
  evidence can be removed once adjudication and dependent ingestion finish.
- Having an external cron process manipulate the database independently of
  the service's validation and ingestion rules.

## Decision requested

Adopt an in-process periodic worker that uses durable ingestion state to find
eligible terminal ranges and idempotently clears raw evidence. Retain compact
job and decision records. If production later requires a separate scheduler,
it should invoke the same service-owned cleanup operation and preserve the
same transactional eligibility checks.
