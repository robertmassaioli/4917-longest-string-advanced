# Proposal 18 AWS receipt adapter foundation

This package contains a transactional DynamoDB `ReceiptStore`, a thin API Gateway HTTP API handler, and injected outbox delivery/repair adapters. The receipt transaction conditionally changes `LEASED` to `SUBMITTED`, updates exact run reservation counters, writes an immutable receipt, and initializes one deterministic ingestion outbox row. The delivery adapter claims durable work, sends a versioned envelope to an injected trusted SQS queue URL, and marks/defer records with conditional lease fencing.

## DynamoDB item layout

Configure four distinct tables with these partition keys:

| Table option | Partition key | Required item fields |
| --- | --- | --- |
| `runs` | `runId` | `ownerId`, `state` (`ACTIVE` or `PAUSED`), optional `expiresAtMs` (epoch milliseconds, DynamoDB `N`), `outstandingUnits`, `outstandingCandidates`, `submittedCandidates`, `revision` |
| `jobs` | `jobId` | `runId`, `campaignId`, `length`, `startId`, `endId`, `state` (`LEASED`), `generation`, `leaseToken`, `leaseExpiresAtMs` (epoch milliseconds, `N`), `semanticsRevision`, `buildId`, `revision` |
| `receipts` | `submissionId` | Written by this adapter: `ownerId`, `runId`, `jobId`, `generation`, `leaseTokenHash`, `contentHash`, `resultJson`, `receivedAt`, `state`, `validation` |
| `outbox` | `outboxId` | Receipt transaction writes `eventId`, `kind`, `submissionId`, `jobId`, `payloadJson`, `createdAtMs`, `dispatchState`, `generation`, `dueAtMs`, `failureCount`, `pendingShard`, and `pendingDueAtMs`; delivery adds lease/failure/dispatched fields |

Candidate IDs, interval endpoints (including the `2^64` exclusive endpoint), generations, revisions, and candidate counters are canonical decimal strings. The adapter uses `BigInt` for their arithmetic and stores them as DynamoDB string attributes. `length` is a decimal string; timestamps are safe-integer epoch milliseconds. New run/job items must start with `revision: "0"`.

The four actions use separate items: job update, run update, receipt put, and outbox put. The job and run conditions are part of their respective `Update` actions, since DynamoDB does not allow two transaction actions to target the same item. DynamoDB transactions are all-or-nothing and permit up to 100 distinct items; see the [official TransactWriteItems reference](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html).

## Outbox delivery

Install `pendingShard` as the partition key and `pendingDueAtMs` as the sort key on an outbox GSI (the adapter receives the index name). Sixteen deterministic shard values (`00`–`15`) spread pending work. `DynamoOutboxStore` uses a strongly consistent read followed by a conditional update to claim a due `PENDING` item or reclaim an expired `DISPATCHING` lease. While claimed, the pending sort key is moved to the lease expiry so scheduled repair can recover work after a crash before send. Claims increment a decimal generation and use a random token; mark/defer operations require both values and the live lease. A successful SQS send precedes `DISPATCHED`, so a process crash or ambiguous send can produce duplicate messages. Every retry keeps the same `eventId`; consumers must deduplicate by it. This is at-least-once delivery, not exactly-once processing.

`createOutboxStreamHandler` handles only DynamoDB Stream `INSERT` hints and returns Lambda partial-batch failures by sequence number. `runOutboxRepair` pages due work with caller supplied page and per-shard bounds and returns cursors for the next scheduled invocation. The stream and repair paths both claim from the durable item before sending. Configure the Lambda event source for partial batch responses. IAM, table/GSI/stream/SQS creation and scheduling are deployment responsibilities; this package does not provision AWS resources or prove deployed integration behavior.

### Legacy outbox rows

Older rows lack dispatch fields and are invisible to the pending GSI. Run `backfillLegacyOutbox` as a bounded, paginated migration with a persisted `cursor` between invocations until it returns no cursor. It conditionally initializes only rows still missing `dispatchState`, preserves each existing `outboxId`, and derives the stable `eventId` from that key. The migration is safe to rerun. Review malformed rows that lack `submissionId` or `jobId` manually; they are skipped. Unknown envelope versions or kinds are marked `FAILED` and remain available for operator inspection in the table; do not silently translate them. Repairing such a row requires an explicit operator decision.

## Handler injection

`createReceiptApiGatewayHandler` accepts a `ReceiptStore` and an `authorize(event)` callback. The callback must return an owner ID derived from the deployment’s verified identity, or `null`; request JSON cannot provide authority. The handler accepts only `POST /api/runs/{runId}/results`, caps the body, and returns `202` after the store resolves. Authentication configuration, API Gateway routing, table creation, and IAM policy remain deployment responsibilities.

The tests use injected in-memory DynamoDB and SQS command clients. They need no AWS credentials and do not claim deployed DynamoDB integration coverage. Fault tests cover claim fencing, lease recovery, ambiguous send duplicates with stable event IDs, bounded backoff, stale index entries, repair bounds, legacy migration, and stream partial failures.
