# Proposal 18 AWS receipt adapter foundation

This package contains a transactional DynamoDB `ReceiptStore` and a thin API Gateway HTTP API handler. It covers only receipt acceptance: conditional `LEASED` to `SUBMITTED`, exact run reservation counter changes, an immutable receipt row, and one deterministic ingestion outbox row. It does not dispatch SQS messages, provision infrastructure, implement the rest of `ApplicationPort`, or choose assurance policy.

## DynamoDB item layout

Configure four distinct tables with these partition keys:

| Table option | Partition key | Required item fields |
| --- | --- | --- |
| `runs` | `runId` | `ownerId`, `state` (`ACTIVE` or `PAUSED`), optional `expiresAtMs` (epoch milliseconds, DynamoDB `N`), `outstandingUnits`, `outstandingCandidates`, `submittedCandidates`, `revision` |
| `jobs` | `jobId` | `runId`, `campaignId`, `length`, `startId`, `endId`, `state` (`LEASED`), `generation`, `leaseToken`, `leaseExpiresAtMs` (epoch milliseconds, `N`), `semanticsRevision`, `buildId`, `revision` |
| `receipts` | `submissionId` | Written by this adapter: `ownerId`, `runId`, `jobId`, `generation`, `leaseTokenHash`, `contentHash`, `resultJson`, `receivedAt`, `state`, `validation` |
| `outbox` | `outboxId` | Written by this adapter: `kind`, `submissionId`, `jobId`, `payloadJson`, `createdAtMs` |

Candidate IDs, interval endpoints (including the `2^64` exclusive endpoint), generations, revisions, and candidate counters are canonical decimal strings. The adapter uses `BigInt` for their arithmetic and stores them as DynamoDB string attributes. `length` is a decimal string; timestamps are safe-integer epoch milliseconds. New run/job items must start with `revision: "0"`.

The four actions use separate items: job update, run update, receipt put, and outbox put. The job and run conditions are part of their respective `Update` actions, since DynamoDB does not allow two transaction actions to target the same item. DynamoDB transactions are all-or-nothing and permit up to 100 distinct items; see the [official TransactWriteItems reference](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html).

## Handler injection

`createReceiptApiGatewayHandler` accepts a `ReceiptStore` and an `authorize(event)` callback. The callback must return an owner ID derived from the deployment’s verified identity, or `null`; request JSON cannot provide authority. The handler accepts only `POST /api/runs/{runId}/results`, caps the body, and returns `202` after the store resolves. Authentication configuration, API Gateway routing, table creation, and IAM policy remain deployment responsibilities.

The tests use an injected in-memory DynamoDB command client. They need no AWS credentials and do not claim deployed DynamoDB integration coverage.
