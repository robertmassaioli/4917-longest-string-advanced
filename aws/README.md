# Proposal 18 AWS receipt adapter foundation

This package contains a transactional DynamoDB `ReceiptStore`, a transactional ingestion adapter, bounded ingestion/planner SQS handlers, a thin API Gateway HTTP API handler, and injected outbox delivery/repair adapters. The receipt transaction conditionally changes `LEASED` to `SUBMITTED`, updates exact run reservation counters, writes an immutable receipt, and initializes one deterministic ingestion outbox row. The ingestion handler verifies that receipt against its immutable submitted job, atomically marks it reported, creates coverage and a pending verification plan, and writes a deterministic planner notification. Reported coverage keeps assurance `unselected`; only a later native replay implementation can advance validation. Winner claims expand through bounded transactions of at most 20 winners, creating deduplicated queued replay jobs and deterministic replay-ready notifications with each cursor update.

## DynamoDB item layout

Configure four distinct tables with these partition keys:

| Table option | Partition key | Required item fields |
| --- | --- | --- |
| `runs` | `runId` | `ownerId`, `state` (`ACTIVE` or `PAUSED`), optional `expiresAtMs` (epoch milliseconds, DynamoDB `N`), `outstandingUnits`, `outstandingCandidates`, `submittedCandidates`, `revision` |
| `jobs` | `jobId` | `runId`, `campaignId`, `length`, `startId`, `endId`, `state` (`LEASED`), `generation`, `leaseToken`, `leaseExpiresAtMs` (epoch milliseconds, `N`), `semanticsRevision`, `buildId`, `revision` |
| `receipts` | `submissionId` | Written by this adapter: `ownerId`, `runId`, `jobId`, `generation`, `leaseTokenHash`, `contentHash`, `resultJson`, `receivedAt`, `state`, `validation` |
| `outbox` | `outboxId` | Receipt acceptance writes a deterministic `EXPAND_VERIFICATION_PLAN` event; page transactions write deterministic `RUN_WINNER_REPLAY` events for new jobs. Rows carry `eventId`, `kind`, `payloadJson`, `createdAtMs`, dispatch state/generation/due/failure fields, and sharded pending index fields; delivery adds lease/failure/dispatched fields |

`DynamoIngestionStore` additionally requires these distinct tables (the receipt and ingestion adapters may share the `jobs` and `receipts` tables):

| Table option | Partition key | Required item fields |
| --- | --- | --- |
| `reportedCoverage` | `jobId` | `submissionId`, exact decimal `startId`/`endId`, `outcomesJson`, `bestScore`, `winnerCount`, `recordedAtMs`, and `assurance: "unselected"` |
| `verificationPlans` | `planId` | Submission/job binding, winner count/cursor, immutable `contentHash` and evaluator identity, decimal `generation`/`revision`, `PENDING`/`EXPANDING`/`COMPLETE` state, lease token/deadline, due/index fields, and timestamps. `COMPLETE` means every winner claim has been planned; it makes no assurance claim |
| `verificationClaims` | `claimId` | One deterministic claim per `(submissionId, winnerIndex)`, exact candidate/claimed score, deterministic `replayId`, and `replayState: PENDING` |
| `replayJobs` | `replayId` | Deterministic hash of fixed-order tuple `(semanticsRevision, length, candidateId, claimedScore)`; stores that tuple, `QUEUED`, generation/revision `"0"`, due/index fields, an empty trusted checkpoint pointer with revision `"0"`, and timestamps |

The ingestion SQS handler consumes version 1 `INGEST_SUBMISSION` envelopes with partial-batch failures. The planner handler consumes `EXPAND_VERIFICATION_PLAN` and creates one page per invocation. A scheduled sharded repair scans due plans in bounded pages, so a missing/lost notification cannot strand a plan. Each planner claim moves its pending-index sort key to the lease deadline; a claim uses decimal generation, a random execution token, and a lease. Page transactions conditionally write claim/replay/outbox rows and advance cursor/revision together. Existing replay rows, including terminal rows and trusted checkpoints, are never overwritten. Repeated reports can therefore create separate evidence claims for one replay job. `RUN_WINNER_REPLAY` is sent through a trusted per-kind queue mapping; this slice only queues replay work and does not execute native replay or mark results verified.

Candidate IDs, interval endpoints (including the `2^64` exclusive endpoint), generations, revisions, and candidate counters are canonical decimal strings. The adapter uses `BigInt` for their arithmetic and stores them as DynamoDB string attributes. `length` is a decimal string; timestamps are safe-integer epoch milliseconds. New run/job items must start with `revision: "0"`.

The receipt transaction uses separate job, run, receipt, and outbox items. The ingestion transaction updates the job and receipt and puts coverage, plan, and planner notification items. Each page transaction writes at most three items per new winner plus one plan update, or 61 actions at the maximum page size. DynamoDB transactions are all-or-nothing and permit up to 100 distinct items; see the [official TransactWriteItems reference](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html).

## Outbox delivery

Install `pendingShard` as the partition key and `pendingDueAtMs` as the sort key on an outbox GSI (the adapter receives the index name). Sixteen deterministic shard values (`00`–`15`) spread pending work. `DynamoOutboxStore` uses a strongly consistent read followed by a conditional update to claim a due `PENDING` item or reclaim an expired `DISPATCHING` lease. While claimed, the pending sort key is moved to the lease expiry so scheduled repair can recover work after a crash before send. Claims increment a decimal generation and use a random token; mark/defer operations require both values and the live lease. A successful SQS send precedes `DISPATCHED`, so a process crash or ambiguous send can produce duplicate messages. Every retry keeps the same `eventId`; consumers must deduplicate by it. This is at-least-once delivery, not exactly-once processing.

Install a second pending GSI on `verificationPlans`, also keyed by `pendingShard` and `pendingDueAtMs`, and pass its name as `verificationPlanPendingIndex`. The plan claim moves `pendingDueAtMs` to the execution lease deadline; a crash leaves the plan discoverable after expiry. Persist the cursor map returned by `runVerificationPlanRepair` between scheduled invocations.

`createOutboxStreamHandler` handles only DynamoDB Stream `INSERT` hints and returns Lambda partial-batch failures by sequence number. `runOutboxRepair` pages due work with caller supplied page and per-shard bounds and returns cursors for the next scheduled invocation. The stream and repair paths both claim from the durable item before sending. Configure the Lambda event source for partial batch responses. IAM, table/GSI/stream/SQS creation and scheduling are deployment responsibilities; this package does not provision AWS resources or prove deployed integration behavior.

### Legacy outbox rows

Older rows lack dispatch fields and are invisible to the pending GSI. Run `backfillLegacyOutbox` as a bounded, paginated migration with a persisted `cursor` between invocations until it returns no cursor. It conditionally initializes only rows still missing `dispatchState`, preserves each existing `outboxId`, and derives the stable `eventId` from that key. The migration is safe to rerun. Review malformed rows that lack `submissionId` or `jobId` manually; they are skipped. Unknown envelope versions or kinds are marked `FAILED` and remain available for operator inspection in the table; do not silently translate them. Repairing such a row requires an explicit operator decision.

## Handler injection

`createReceiptApiGatewayHandler` accepts a `ReceiptStore` and an `authorize(event)` callback. The callback must return an owner ID derived from the deployment’s verified identity, or `null`; request JSON cannot provide authority. The handler accepts only `POST /api/runs/{runId}/results`, caps the body, and returns `202` after the store resolves. Authentication configuration, API Gateway routing, table creation, and IAM policy remain deployment responsibilities.

The tests use injected in-memory DynamoDB and SQS command clients. They need no AWS credentials and do not claim deployed DynamoDB integration coverage. Fault tests cover claim fencing, lease recovery, ambiguous send duplicates with stable event IDs, bounded backoff, stale index entries, repair bounds, legacy migration, and stream partial failures.
