# Proposal 18 AWS receipt and guest API foundation

This package contains the Proposal 18 AWS adapters, a guest campaign HTTP API deployment slice, and a bounded winner-replay runtime. `DynamoApplicationPort` composes the guest, lease, lifecycle, receipt, ingestion, and read adapters behind the portable coordinator interface. The receipt transaction conditionally changes `LEASED` to `SUBMITTED`, updates exact run reservation counters, writes an immutable receipt, and initializes one deterministic ingestion outbox row. The ingestion handler verifies that receipt against its immutable submitted job, atomically marks it reported, decrements the pending-ingestion counter once, creates coverage and a pending verification plan, and writes a deterministic planner notification. Reported coverage keeps assurance `unselected`; replay state records evidence without choosing the open assurance policy. Winner claims expand through bounded transactions of at most 20 winners, creating deduplicated replay jobs and deterministic ready notifications.

## DynamoDB item layout

Configure four distinct tables with these partition keys:

| Table option | Partition key | Required item fields |
| --- | --- | --- |
| `runs` | `runId` | `ownerId`, `state`, optional `expiresAtMs` (epoch milliseconds, DynamoDB `N`), `outstandingUnits`, `outstandingCandidates`, `submittedCandidates`, `pendingIngestionCount` (DynamoDB `N`), `revision` |
| `jobs` | `jobId` | `runId`, `campaignId`, `length`, `startId`, `endId`, `state` (`LEASED`), `generation`, `leaseToken`, `leaseExpiresAtMs` (epoch milliseconds, `N`), `semanticsRevision`, `buildId`, `revision` |
| `receipts` | `submissionId` | Written by this adapter: `ownerId`, `runId`, `receiptRunId`, `receiptSortKey`, `jobId`, `generation`, `leaseTokenHash`, `contentHash`, `resultJson`, `receivedAt`, `state`, `validation`; `RECEIVED` items also carry sparse `ingestPendingShard`/`ingestPendingDueAtMs` recovery keys, removed atomically by ingestion |
| `outbox` | `outboxId` | Receipt acceptance writes a deterministic `EXPAND_VERIFICATION_PLAN` event; page transactions write deterministic `RUN_WINNER_REPLAY` events for new jobs. Rows carry `eventId`, `kind`, `payloadJson`, `createdAtMs`, dispatch state/generation/due/failure fields, and sharded pending index fields; delivery adds lease/failure/dispatched fields |

`DynamoIngestionStore` additionally requires these distinct tables (the receipt and ingestion adapters may share the `jobs` and `receipts` tables):

| Table option | Partition key | Required item fields |
| --- | --- | --- |
| `reportedCoverage` | `jobId` | `submissionId`, `runId`, `evidenceRunId`, `evidenceSortKey`, exact decimal `startId`/`endId`, `outcomesJson`, `bestScore`, `winnerCount`, `recordedAtMs`, and `assurance: "unselected"` |
| `verificationPlans` | `planId` | Submission/job binding, winner count/cursor, immutable `contentHash` and evaluator identity, decimal `generation`/`revision`, `PENDING`/`EXPANDING`/`COMPLETE` state, lease token/deadline, due/index fields, and timestamps. `COMPLETE` means every winner claim has been planned; it makes no assurance claim |
| `verificationClaims` | `claimId` | One deterministic claim per `(submissionId, winnerIndex)`, `winnerSortKey`, exact candidate/claimed score, deterministic `replayId`, and `replayState: PENDING` |
| `replayJobs` | `replayId` | Deterministic hash of fixed-order tuple `(semanticsRevision, length, candidateId, claimedScore)`; stores that tuple plus `sourceEvaluatorBuildId`, `QUEUED`, decimal generation/revision `"0"`, failure count, due/index fields, an empty trusted checkpoint pointer with revision `"0"`, and timestamps |

The ingestion SQS handler consumes version 1 `INGEST_SUBMISSION` envelopes with partial-batch failures. The planner handler consumes `EXPAND_VERIFICATION_PLAN` and creates one page per invocation. A scheduled sharded repair scans due plans in bounded pages, so a missing/lost notification cannot strand a plan. Each planner claim moves its pending-index sort key to the lease deadline; a claim uses decimal generation, a random execution token, and a lease. Page transactions conditionally write claim/replay/outbox rows and advance cursor/revision together. Existing replay rows, including terminal rows and trusted checkpoints, are never overwritten. Repeated reports can therefore create separate evidence claims for one replay job. `RUN_WINNER_REPLAY` is sent through a trusted per-kind queue mapping.

Install the read-model GSIs with partition/sort keys `receiptRunId`/`receiptSortKey` on `receipts`, `evidenceRunId`/`evidenceSortKey` on `reportedCoverage`, and `submissionId`/`winnerSortKey` on `verificationClaims`. `DynamoRunReadModel` treats GSI results as hints and strongly rereads base-table rows. Receipt and evidence-summary lists are keyset-paged at a server-clamped maximum of 100; summaries contain `winnerCount` only and never fetch claims or replay jobs. Winner details are available through the separate `listEvidenceWinners` page, also capped at 100; list cursors are run/list bound and winner cursors are submission bound. Pages are current views rather than snapshots, so clients should deduplicate by submission/job identity between polls. The run row's `pendingIngestionCount` is authoritative and maintained atomically on receipt creation and first ingestion acceptance; duplicate delivery does not decrement it again.

The replay SQS consumer executes one slice per record. Its injected trusted executor declares the supported `semanticsRevision` and server-owned native `buildId`; the source evaluator build is retained separately, and terminal evidence records the native executor build. A successful pending slice atomically writes `PENDING_CONTINUATION`, `readyAtMs`, the immutable checkpoint pointer/revision, and the job revision, then acknowledges the current message. A one-minute scheduled dispatcher scans the replay pending GSI and transactionally moves due continuations (or expired execution leases) to `QUEUED` while writing a revision-keyed outbox event. QUEUED jobs remain indexed at a bounded retry time until claimed, so lost or dead-lettered notifications are reissued with fresh event IDs. Claims move the index deadline to the worker lease. This avoids recursive self-invocation. Native/process/checkpoint infrastructure failures retain the last trusted checkpoint and use bounded backoff through this same scheduled path; they never become candidate rejections. The outbox sender delivers events to the trusted replay queue. Configure the SQS handler's remaining-time budget so it leaves at least the native timeout, termination grace, checkpoint persistence, and DynamoDB commit margin before starting a slice.

Checkpoint bytes are stored in S3 under content-addressed SHA-256 keys, with conditional immutable puts. Existing objects are read and byte-verified before a duplicate put is accepted. Both reads and writes enforce a hard 32 MiB cap; streams are counted as they arrive, including when S3 omits `ContentLength`. Pending checkpoint writes happen before the DynamoDB transaction; an unreferenced object after a failed transaction is eligible for later lifecycle cleanup. The AWS runtime uses the same bounded P18R subprocess framing as the SQLite scheduler.

Candidate IDs, interval endpoints (including the `2^64` exclusive endpoint), generations, revisions, and candidate counters are canonical decimal strings. The adapter uses `BigInt` for their arithmetic and stores them as DynamoDB string attributes. `length` is a decimal string; timestamps are safe-integer epoch milliseconds. New run/job items must start with `revision: "0"`.

The receipt transaction uses separate job, run, receipt, and outbox items. The ingestion transaction updates the job and receipt and puts coverage, plan, and planner notification items. Each page transaction writes at most three items per new winner plus one plan update, or 61 actions at the maximum page size. DynamoDB transactions are all-or-nothing and permit up to 100 distinct items; see the [official TransactWriteItems reference](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html).

## Outbox delivery

Install `pendingShard` as the partition key and `pendingDueAtMs` as the sort key on an outbox GSI (the adapter receives the index name). Sixteen deterministic shard values (`00`–`15`) spread pending work. `DynamoOutboxStore` uses a strongly consistent read followed by a conditional update to claim a due `PENDING` item or reclaim an expired `DISPATCHING` lease. While claimed, the pending sort key is moved to the lease expiry so scheduled repair can recover work after a crash before send. Claims increment a decimal generation and use a random token; mark/defer operations require both values and the live lease. A successful SQS send precedes `DISPATCHED`, so a process crash or ambiguous send can produce duplicate messages. Every retry keeps the same `eventId`; consumers must deduplicate by it. This is at-least-once delivery, not exactly-once processing.

Install pending GSIs on `verificationPlans` and `replayJobs`, keyed by `pendingShard` and `pendingDueAtMs`; pass their names as `verificationPlanPendingIndex` and `pendingIndex`. Plan/replay claims move the pending sort key to the execution lease deadline; a crash leaves the item discoverable after expiry. Persist the cursor maps returned by `runVerificationPlanRepair` and `runWinnerReplayRepair` between scheduled invocations. Replay repair has hard per-invocation job and per-shard page bounds. A successful continuation is first `PENDING_CONTINUATION`; the scheduled repair transaction creates the next durable outbox notification only after `readyAtMs` is due. QUEUED jobs stay indexed at `queueRetryMs` until claimed to recover messages lost to poison handling or delivery configuration errors. A normal compute continuation defaults to a one-minute ready delay; infrastructure retry delays use exponential backoff.

`createOutboxStreamHandler` handles only DynamoDB Stream `INSERT` hints for `INGEST_SUBMISSION`, `EXPAND_VERIFICATION_PLAN`, and `RUN_WINNER_REPLAY`, returning Lambda partial-batch failures by sequence number. `READY_INTERVAL` is deliberately left pending and untouched; consumption by the allocator ready-notification path remains open. `runOutboxRepair` pages due work with caller supplied page and per-shard bounds and returns cursors for the next scheduled invocation. The guest SAM template wires the results, planner, and replay queues, bounded consumers, stream dispatcher, and scheduled repairs. A receipt due-index repair can rearm the original deterministic `ingest:${submissionId}` event even after its prior SQS copy aged out or reached a DLQ. The replay-only SAM template remains an independent replay deployment. Neither template proves deployed AWS integration behavior.

### Legacy outbox rows

Older rows lack dispatch fields and are invisible to the pending GSI. Run `backfillLegacyOutbox` as a bounded, paginated migration with a persisted `cursor` between invocations until it returns no cursor. It conditionally initializes only rows still missing `dispatchState`, preserves each existing `outboxId`, and derives the stable `eventId` from that key. The migration is safe to rerun. Review malformed rows that lack `submissionId` or `jobId` manually; they are skipped. Unknown envelope versions or kinds are marked `FAILED` and remain available for operator inspection in the table; do not silently translate them. Repairing such a row requires an explicit operator decision.

## Handler injection

`createReceiptApiGatewayHandler` accepts a `ReceiptStore` and an `authorize(event)` callback. The callback must return an owner ID derived from the deployment’s verified identity, or `null`; request JSON cannot provide authority. The standalone handler accepts only `POST /api/runs/{runId}/results`, caps the body, and returns `202` after the store resolves. The guest SAM deployment instead routes the composed, cookie-authenticated `guestApiHandler`, which exposes the corresponding results route. The separate receipt-only handler still needs its own route and IAM configuration if deployed independently.

The tests use injected in-memory DynamoDB, SQS and S3 clients. They need no AWS credentials and do not claim deployed DynamoDB integration coverage. Fault tests cover claim fencing, lease recovery, ambiguous send duplicates with stable event IDs, bounded backoff, stale index entries, replay repair shard rotation, S3 corruption/interruption/size limits, relocatable Lambda bundles, legacy migration, and stream partial failures. An optional DynamoDB Local integration test creates the tables and indexes from the guest SAM template and exercises the composed guest/run/lease/receipt/readback path with the real SDK.

## Replay-only Lambda package

Install the AWS package dependencies and build from the repository root:

```sh
cd web/aws
npm ci
npm run build:lambda
```

The build creates `web/aws/dist/` with one ESM Lambda bundle, production AWS SDK dependencies, a native artifact manifest, and the `4917-replay-worker` executable. On Linux the worker is compiled there. On macOS the script uses Docker to compile an x86_64 Amazon Linux 2023 worker. The Linux worker package has been built with Docker in the development environment; this is package-build evidence, not a live Lambda deployment. The manifest records the worker SHA-256 as its build ID and pins `REPLAY_SEMANTICS_REVISION` (default `machine-v1`); use the exact semantics revision stored on replay jobs. Lambda resolves the worker beside its emitted bundle, so the package can move without relying on the source checkout or current working directory.

`web/aws/replay-only-template.yaml` is a minimal SAM template for the replay service: replay jobs and outbox tables, repair state, retained checkpoint bucket, replay SQS queue and DLQ, the one-slice worker, outbox stream dispatcher, scheduled recovery, bounded concurrency, and CloudWatch alarms. The scheduled repair functions use EventBridge Scheduler through SAM `ScheduleV2`; replay repair persists its starting shard and per-shard cursors on every successful run. The outbox dispatcher has stream read permissions and filters to `RUN_WINNER_REPLAY`; the outbox recovery query filters by event kind so it does not claim unrelated outbox work.

Build and inspect the generated package before deployment:

```sh
sam validate --template-file dist/template.yaml --region us-east-1 --lint
sam build --template-file dist/template.yaml --region us-east-1
```

The replay-only template intentionally covers only its replay resources and handlers; it does not contain the guest API, CloudFront, account, leaderboard, search allocation, or Droplet deployment resources. The guest API is provisioned separately by `guest-api-template.yaml`. Deploying either template remains a separate operator action, and neither has been deployed or validated against a live AWS account as part of this slice.

## Guest campaign HTTP API package

`web/aws/guest-api-template.yaml` is the bounded guest API slice. It routes root and catch-all HTTP API v2 payloads to `http-api-lambda.guestApiHandler`, provisions all 16 distinct tables and the six GSIs used by `guest-api-composition.ts`, and grants the API Lambda only the required DynamoDB operations on those table and index ARNs. Tables are retained and start at one read and one write capacity unit each (including each GSI); this is a low-volume pilot setting and should be changed deliberately after observing throttles and cost. The API Lambda has reserved concurrency 2.

The packaged `guest-campaigns.json` is capped at 4 KiB and its SHA-256 is pinned in the template. It provisions only the `longest-program-search-v1` length-16 campaign. Both the API Lambda and the CloudFormation bootstrap custom resource verify that digest. Bootstrap conditionally writes each campaign to the campaign table; a repeated create/update is idempotent only while the campaign definition is unchanged. Deletion does not remove campaign rows. Add a new campaign ID for a new immutable evaluator definition.

Build and validate the package from `web/aws/`:

```sh
npm ci
npm run build:guest-api-lambda
sam validate --template-file dist/template.yaml
sam build --template-file dist/template.yaml
```

For a later operator deployment, upload the SAM build artifacts and deploy the built template from `web/aws/`:

```sh
sam package --template-file .aws-sam/build/template.yaml --s3-bucket YOUR_ARTIFACT_BUCKET --output-template-file packaged.yaml
sam deploy --template-file packaged.yaml --stack-name proposal18-guest-api --capabilities CAPABILITY_IAM --parameter-overrides PublicOrigin=https://YOUR_BROWSER_APP_ORIGIN
```

The campaign digest default matches the committed asset. If changing `guest-campaigns.json`, update `CampaignConfigSha256` to its lowercase SHA-256 before packaging. Do not deploy until `sam validate`, `sam build`, and the target account's API Gateway/CloudFormation behavior have been checked. The deployment template is not evidence of a live AWS deployment.

The guest SAM template now connects receipt acceptance through ingestion, paged winner planning, replay, and scheduled recovery. Length-16 AWS leases require a complete `16^9` suffix range for one seven-nibble prefix; run allowances must be whole ranges, allocation chunks must fit one complete range, and shard boundaries must align to those ranges. The allocator does not yet run the local certified suffix generalizer or persist those certificates. Allocator `READY_INTERVAL` notification consumption also remains unimplemented, so planned work that depends on ready-interval publication still needs that separate consumer. The separately documented replay-only template remains independent and does not attach its worker to this API's outbox.

## Optional Google and GitHub sign-in

The guest API supports optional account login without changing guest/run
ownership. Provide `GoogleClientId` and `GoogleClientSecret` and/or
`GitHubClientId` and `GitHubClientSecret` as SAM parameter overrides. Secrets
are `NoEcho` template parameters; supply them through the deployment secret
workflow and do not commit them. Register the exact public-origin callbacks
`https://YOUR_BROWSER_APP_ORIGIN/api/account/callback/google` and
`https://YOUR_BROWSER_APP_ORIGIN/api/account/callback/github` with the providers.
Absent credentials disable sign-in while guest endpoints remain available.

The browser uses same-origin empty form POST `/api/account/{google|github}/start`
and `POST /api/account/logout`; provider callbacks are GET routes. Successful login
sets an opaque HttpOnly Secure SameSite=Lax `p18_account` cookie. The initiating
guest cookie is SameSite=Lax for the top-level provider callback. `GET
/api/account/session` returns only `{ "authenticated": true }` (200) or
`{ "authenticated": false }` (401). OAuth attempts are short-lived, one-use,
and provider/origin/guest-session bound; the API stores only provider identity
keys and account-session hashes, never provider tokens or email/profile claims.

### Optional DynamoDB Local integration

With Docker available, start DynamoDB Local in one terminal and run the real-SDK acceptance flow from `web/aws/`. It creates unique tables from the guest SAM schemas and exercises receipt ingestion recovery, paged planning, replay checkpoint and terminal commits, stale claim fencing, stream/outbox repair, and the untouched READY interval event:

```sh
docker run --rm --platform linux/arm64 --name proposal18-dynamodb-local -p 8000:8000 amazon/dynamodb-local:latest -jar DynamoDBLocal.jar -sharedDb
DYNAMODB_LOCAL_ENDPOINT=http://127.0.0.1:8000 node --experimental-strip-types --test dynamodb-local-integration.test.ts
```

The integration test creates uniquely named tables from the template schemas, seeds the configured campaign, runs the composed guest session/run/lease/receipt flow, reads the receipt back through its GSI, and removes only its own uniquely named tables. It is skipped by the normal `npm test` run unless `DYNAMODB_LOCAL_ENDPOINT` is set. This slice's local verification used the command above with DynamoDB Local image `amazon/dynamodb-local:latest` (linux/arm64); the integration test passed. This is local emulator evidence, not AWS integration evidence.

The account boundary uses retained `AccountsTable`, `AccountSessionsTable`,
and `GuestAccountClaimsTable` resources. Provider identity is keyed by a
SHA-256 of the exact `(provider, issuer, subject)` tuple; account IDs have
separate reservation records so link transactions can condition-check them
without a scan. Each guest has one claim row, and `by-account` pages all guest
memberships for cross-device history; an account can link multiple guests.
Account sessions store only token hashes. `DynamoAccountStore` claims one
guest in a bounded three-item transaction, with no per-login membership fanout.
Its dedicated DynamoDB Local test can be run with the same
`DYNAMODB_LOCAL_ENDPOINT` and verifies provider retries, session revocation,
and claim idempotence/conflict handling. No OAuth route is part of this
persistence slice.
