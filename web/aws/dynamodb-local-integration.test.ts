import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, GetItemCommand, PutItemCommand, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { canonicalUnitResultBytes, parseCanonicalUnitResult } from "../../shared/domain.ts";
import { createGuestApiComposition, type GuestApiConfig } from "./guest-api-composition.ts";
import { DynamoIngestionStore } from "./dynamo-ingestion-store.ts";
import { DynamoOutboxStore, createOutboxStreamHandler, runOutboxRepair, shardFor } from "./dynamo-outbox.ts";
import { runIngestionRepair } from "./ingestion-repair.ts";
import { createSqsIngestionHandler, createSqsVerificationPlanHandler, runVerificationPlanRepair } from "./sqs-ingestion-handler.ts";
import { DynamoWinnerReplayStore } from "./dynamo-winner-replay-store.ts";
import { createSqsWinnerReplayHandler, runWinnerReplayRepair } from "./sqs-winner-replay-handler.ts";

const endpoint = process.env.DYNAMODB_LOCAL_ENDPOINT;
const template = JSON.parse(readFileSync(new URL("./guest-api-template.yaml", import.meta.url), "utf8"));
const asset = JSON.parse(readFileSync(new URL("./guest-campaigns.json", import.meta.url), "utf8"));
const campaign = asset[0];
if (endpoint) {
  const host = new URL(endpoint).hostname;
  if (!new Set(["127.0.0.1", "localhost", "::1"]).has(host)) throw new Error("DYNAMODB_LOCAL_ENDPOINT must resolve to loopback");
}

test("DynamoDB Local executes composed guest, run, lease, receipt, and readback path using template schemas", { skip: !endpoint }, async () => {
  const client = new DynamoDBClient({ endpoint, region: "us-east-1", credentials: { accessKeyId: "local", secretAccessKey: "local" } });
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const resourceTables = Object.entries(template.Resources).filter(([, value]: [string, any]) => value.Type === "AWS::DynamoDB::Table");
  const names = Object.fromEntries(resourceTables.map(([logical]: [string, any]) => [logical, `${logical}-${suffix}`]));
  const tableNames = Object.fromEntries(Object.entries(names).map(([logical, name]) => [logical, name as string]));
  try {
    for (const [logical, resource] of resourceTables as [string, any][]) {
      const p = resource.Properties;
      await client.send(new CreateTableCommand({ TableName: tableNames[logical as keyof typeof tableNames],
        BillingMode: p.BillingMode, ProvisionedThroughput: p.ProvisionedThroughput, AttributeDefinitions: p.AttributeDefinitions,
        KeySchema: p.KeySchema, GlobalSecondaryIndexes: p.GlobalSecondaryIndexes,
        ...(p.StreamSpecification ? { StreamSpecification: { StreamEnabled: true, ...p.StreamSpecification } } : {}) }));
    }
    await Promise.all(Object.values(tableNames).map(TableName => waitUntilTableExists({ client, maxWaitTime: 60 }, { TableName })));
    const tables = { accounts: tableNames.AccountsTable, accountSessions: tableNames.AccountSessionsTable,
      guestAccountClaims: tableNames.GuestAccountClaimsTable, oauthLoginAttempts: tableNames.OAuthLoginAttemptsTable,
      contributionIdentityLinks: tableNames.ContributionIdentityLinksTable, contributionSnapshots: tableNames.ContributionSnapshotsTable,
      contributionLedger: tableNames.ContributionLedgerTable, contributionAliases: tableNames.ContributionAliasesTable,
      contributionSuppressed: tableNames.ContributionSuppressedTable, contributionSnapshotBuild: tableNames.ContributionSnapshotBuildTable,
      guests: tableNames.GuestsTable, guestSessions: tableNames.GuestSessionsTable, campaigns: tableNames.CampaignsTable,
      runs: tableNames.RunsTable, allocationShards: tableNames.AllocationShardsTable, readyIntervals: tableNames.ReadyIntervalsTable,
      jobs: tableNames.JobsTable, leaseRequests: tableNames.LeaseRequestsTable, outbox: tableNames.OutboxTable,
      leaseRenewals: tableNames.LeaseRenewalsTable, returnedJobs: tableNames.ReturnedJobsTable, receipts: tableNames.ReceiptsTable,
      reportedCoverage: tableNames.ReportedCoverageTable, verificationPlans: tableNames.VerificationPlansTable,
      verificationClaims: tableNames.VerificationClaimsTable, replayJobs: tableNames.ReplayJobsTable };
    await client.send(new PutItemCommand({ TableName: tables.campaigns, Item: { campaignId: { S: campaign.campaignId },
      length: { N: String(campaign.length) }, semanticsRevision: { S: campaign.evaluator.semanticsRevision }, buildId: { S: campaign.evaluator.buildId } } }));
    let now = 1_800_000_000_000;
    const config: GuestApiConfig = { publicOrigin: "https://local.example", tables,
      indexes: { jobsByRun: "by-run", jobsByLeaseDue: "by-lease-due", receiptsByRun: "by-run", evidenceByRun: "by-run",
        claimsBySubmission: "by-submission", verificationPlanPending: "pending-index" }, campaigns: asset,
      leasePolicy: { leaseDurationMs: 60_000, leaseRenewalIntervalMs: 20_000, maxCandidatesPerUnit: "16",
        maxOutstandingUnits: 2, maxOutstandingCandidates: "32" }, allocationChunkCandidates: "16", allocationShardCount: 1 };
    let nextId = 0, nextToken = 0;
    const composition = createGuestApiComposition({ client, config, clock: () => now,
      idFactory: () => `${suffix}-local-${++nextId}`, tokenFactory: () => `${suffix}-${String(++nextToken).padStart(80, "t")}` });
    const event = (method: string, rawPath: string, headers: Record<string, string> = {}, body?: unknown) => ({
      requestContext: { http: { method } }, rawPath,
      headers: { host: "local.example", origin: config.publicOrigin, "x-forwarded-proto": "https", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const session = await composition.handler(event("POST", "/api/guest-session"));
    const cookie = session.headers["set-cookie"].split(";", 1)[0];
    const runResponse = await composition.handler(event("POST", "/api/runs", { cookie }, { campaignId: campaign.campaignId, candidateAllowance: "16" }));
    assert.equal(runResponse.statusCode, 201, runResponse.body);
    const runId = JSON.parse(runResponse.body).run.runId;
    const leaseResponse = await composition.handler(event("POST", `/api/runs/${runId}/lease`, { cookie }, { requestId: "local-request", requestedCandidates: "16" }));
    assert.equal(leaseResponse.statusCode, 200, leaseResponse.body);
    const assignment = JSON.parse(leaseResponse.body).assignment;
    assert.equal(BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId), 16n, JSON.stringify(assignment));
    const unit = parseCanonicalUnitResult({ protocolVersion: 1, kind: "unit-result", jobId: assignment.jobId,
      campaignId: assignment.campaignId, runId, length: assignment.length, interval: assignment.interval,
      leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
      outcomes: { halted: "16", cycled: "0", pruned: "0", errors: "0" }, bestScore: "1",
      winners: Array.from({ length: 16 }, (_, id) => ({ id: String(id), score: "1" })) }, assignment);
    const { validation: _validation, ...result } = unit;
    const contentHash = createHash("sha256").update(canonicalUnitResultBytes(result), "utf8").digest("hex");
    const receipt = await composition.handler(event("POST", `/api/runs/${runId}/results`, { cookie },
      { submissionId: "local-submission", assignment, result, contentHash }));
    assert.equal(receipt.statusCode, 202, receipt.body);
    const readback = await composition.handler(event("GET", `/api/runs/${runId}`, { cookie }));
    assert.equal(readback.statusCode, 200, readback.body);
    const page = JSON.parse(readback.body);
    assert.equal(page.receipts.items.length, 1);
    assert.equal(page.receipts.items[0].submissionId, "local-submission");
    assert.equal(page.pendingIngestionCount, 1);

    const ingestStore = new DynamoIngestionStore({ client, tables, verificationPlanPendingIndex: "pending-index", clock: () => now,
      token: (() => { let value = 0; return () => `ingest-token-${++value}`; })() });
    const outbox = new DynamoOutboxStore({ client, table: tables.outbox, pendingIndex: "pending-index", receiptsTable: tables.receipts,
      clock: () => now, token: (() => { let value = 0; return () => `outbox-token-${++value}`; })() });
    const queues: Record<string, string[]> = { results: [], planner: [], replay: [] };
    let failFirstSend = true;
    const sender = { async send(envelope: any) {
      const queueName = envelope.kind === "INGEST_SUBMISSION" ? "results" : envelope.kind === "EXPAND_VERIFICATION_PLAN" ? "planner" : "replay";
      queues[queueName].push(JSON.stringify(envelope));
      if (failFirstSend) { failFirstSend = false; throw new Error("ambiguous send after SQS accepted message"); }
    } };
    const outboxStream = await createOutboxStreamHandler({ store: outbox, sender, leaseMs: 10_000 });
    const eventRow = async (eventId: string) => (await client.send(new GetItemCommand({ TableName: tables.outbox,
      Key: { outboxId: { S: eventId } }, ConsistentRead: true }))).Item;
    const streamRecord = (item: any, sequence: string) => ({ eventName: "INSERT", dynamodb: { SequenceNumber: sequence,
      NewImage: Object.fromEntries(Object.entries(item).map(([key, value]: [string, any]) => [key, value])) } });
    const ingestEventId = "ingest:local-submission";
    const originalIngest = await eventRow(ingestEventId);
    const firstDispatch = await outboxStream({ Records: [streamRecord(originalIngest, "1")] });
    assert.deepEqual(firstDispatch.batchItemFailures, [{ itemIdentifier: "1" }]);
    const afterAmbiguousSend = await eventRow(ingestEventId);
    assert.equal(afterAmbiguousSend.dispatchState.S, "PENDING", JSON.stringify(afterAmbiguousSend));
    assert.equal(afterAmbiguousSend.failureCount.N, "1", JSON.stringify(afterAmbiguousSend));
    now += 1_000;
    await outboxStream({ Records: [streamRecord(originalIngest, "2")] });
    assert.equal(queues.results.length, 2);
    assert.equal(JSON.parse(queues.results[0]).eventId, JSON.parse(queues.results[1]).eventId, "ambiguous send retry keeps deterministic identity");
    queues.results.length = 0; // Model an accepted SQS copy aged out before ingestion.
    const ingestionRecovery = await runIngestionRepair({ client, receiptsTable: tables.receipts, pendingIndex: "pending-ingestion-index",
      outbox, clock: () => now, pageSize: 10, maxPagesPerShard: 1, maxReceiptsPerInvocation: 100 });
    assert.equal(ingestionRecovery.rearmed, 1, "receipt due index rearms a DISPATCHED ingestion event");
    await runOutboxRepair({ store: outbox, sender, shardCount: 16, pageSize: 10, maxPagesPerShard: 1,
      leaseMs: 10_000, kind: "INGEST_SUBMISSION" });
    assert.equal(queues.results.length, 1);
    assert.equal(JSON.parse(queues.results[0]).eventId, "ingest:local-submission");
    const ingestion = createSqsIngestionHandler(ingestStore);
    const duplicateIngestion = await ingestion({ Records: [queues.results[0], queues.results[0]].map((body, index) => ({ messageId: `ingest-${index}`, body })) });
    assert.deepEqual(duplicateIngestion.batchItemFailures, []);
    const coverage = await client.send(new GetItemCommand({ TableName: tables.reportedCoverage, Key: { jobId: { S: assignment.jobId } }, ConsistentRead: true }));
    assert.equal(coverage.Item?.winnerCount.N, "16");
    const acceptedReceipt = (await client.send(new GetItemCommand({ TableName: tables.receipts, Key: { submissionId: { S: "local-submission" } }, ConsistentRead: true }))).Item!;
    assert.equal(acceptedReceipt.state.S, "REPORTED");
    assert.equal(acceptedReceipt.ingestPendingShard, undefined, "ingestion atomically clears the receipt recovery GSI keys");
    const planId = "verify:local-submission";
    const planEventId = `plan:${planId}`;
    await outboxStream({ Records: [streamRecord(await eventRow(planEventId), "3")] });
    assert.equal(queues.planner.length, 1);
    const planner = createSqsVerificationPlanHandler(ingestStore, { leaseMs: 10_000, pageSize: 5 });
    await planner({ Records: [{ messageId: "plan-page-1", body: queues.planner[0] }] });
    const planAfterFirstPage = (await client.send(new GetItemCommand({ TableName: tables.verificationPlans, Key: { planId: { S: planId } }, ConsistentRead: true }))).Item!;
    assert.equal(planAfterFirstPage.nextWinnerIndex.N, "5");
    const expiredPlanClaim = await ingestStore.claimVerificationPlan(planId, 100);
    assert.ok(expiredPlanClaim);
    now += 101;
    const planRepair = await runVerificationPlanRepair({ store: ingestStore, shardCount: 16, pageSize: 50, maxPagesPerShard: 2,
      maxPlansPerPage: 50, maxPlansPerInvocation: 50, leaseMs: 10_000 });
    assert.ok(planRepair.claimed >= 1, "repair reclaims the expired partial plan and completes the next page");
    const completedPlan = (await client.send(new GetItemCommand({ TableName: tables.verificationPlans, Key: { planId: { S: planId } }, ConsistentRead: true }))).Item!;
    assert.equal(completedPlan.state.S, "COMPLETE");
    assert.equal(completedPlan.nextWinnerIndex.N, "16");

    const replayStore = new DynamoWinnerReplayStore({ client, replayJobs: tables.replayJobs, outbox: tables.outbox, pendingIndex: "pending-index",
      clock: () => now, continuationDelayMs: 1, token: (() => { let value = 0; return () => `replay-token-${++value}`; })() });
    const recoveredOutbox = await runOutboxRepair({ store: outbox, sender, shardCount: 16, pageSize: 50, maxPagesPerShard: 2, leaseMs: 10_000 });
    assert.ok(recoveredOutbox.dispatched >= 16, "outbox repair recovers lost replay stream notifications");
    assert.equal(queues.replay.length, 16);
    const objects = new Map<string, Uint8Array>();
    const objectStore = {
      async put(bytes: Uint8Array) {
        const copy = new Uint8Array(bytes), sha256 = createHash("sha256").update(copy).digest("hex");
        objects.set(sha256, copy); return { version: 1 as const, sha256, length: copy.byteLength };
      },
      async read(ref: { sha256: string }) { const bytes = objects.get(ref.sha256); if (!bytes) throw new Error("checkpoint missing"); return new Uint8Array(bytes); },
    };
    const replayCalls = new Map<string, number>();
    const executor = { buildId: "native-test", semanticsRevision: "machine-v1", async runSlice(input: { replayId: string; checkpoint: Uint8Array | null }) {
      const count = (replayCalls.get(input.replayId) ?? 0) + 1; replayCalls.set(input.replayId, count);
      return input.replayId === selectedReplayId && count === 1
        ? { status: "pending" as const, actualScore: "1", steps: "1", checkpoint: new Uint8Array([1, 2, 3]) }
        : { status: "halted" as const, actualScore: "1", steps: "2" };
    } };
    const selectedReplayId = JSON.parse(queues.replay[0]).replayId as string;
    const replayWorker = createSqsWinnerReplayHandler({ store: replayStore, objects: objectStore, executor, leaseMs: 10_000 });
    const staleReplayClaim = await replayStore.claimWinnerReplay(selectedReplayId, 10_000);
    assert.ok(staleReplayClaim);
    now += 10_001;
    assert.ok(await replayStore.claimWinnerReplay(selectedReplayId, 10_000), "expired replay claim can be reclaimed");
    await assert.rejects(replayStore.commitWinnerReplaySlice(staleReplayClaim!,
      { status: "halted", actualScore: "1", steps: "2", executorBuildId: "native-test" }),
    "stale replay claimant is fenced from terminal commit");
    now += 10_001; // Let the recovery claim expire so the captured SQS delivery can take ownership.
    const replayPendingResult = await replayWorker({ Records: [{ messageId: "replay-pending", body: queues.replay[0] }] });
    let selected = (await client.send(new GetItemCommand({ TableName: tables.replayJobs, Key: { replayId: { S: selectedReplayId } }, ConsistentRead: true }))).Item!;
    assert.equal(selected.state.S, "PENDING_CONTINUATION", JSON.stringify({ replayPendingResult, selected, envelope: queues.replay[0] }));
    assert.notEqual(selected.checkpointPointer.S, "");
    now += 1_000;
    const replayRepair = await runWinnerReplayRepair({ store: replayStore, shardCount: 16, pageSize: 10, maxPagesPerShard: 1,
      maxJobsPerInvocation: 20, startingShard: Number(shardFor(selectedReplayId)) });
    assert.ok(replayRepair.notified >= 1, "scheduled repair creates a continuation for an expired replay");
    const continuationId = `replay:${selectedReplayId}:${selected.revision.S}`;
    await outboxStream({ Records: [streamRecord(await eventRow(continuationId), "4")] });
    assert.ok(queues.replay.length >= 17, "stream dispatcher handles continuation outbox inserts");
    const replayTerminalResult = await replayWorker({ Records: [{ messageId: "replay-terminal", body: queues.replay.at(-1)! }] });
    selected = (await client.send(new GetItemCommand({ TableName: tables.replayJobs, Key: { replayId: { S: selectedReplayId } }, ConsistentRead: true }))).Item!;
    assert.equal(selected.state.S, "REPLAYED", JSON.stringify({ replayTerminalResult, selected, envelope: queues.replay.at(-1) }));
    assert.equal(selected.checkpointPointer, undefined, "terminal replay commit removes the checkpoint pointer");

    const readyEventId = "ready:untouched";
    await client.send(new PutItemCommand({ TableName: tables.outbox, Item: { outboxId: { S: readyEventId }, eventId: { S: readyEventId },
      kind: { S: "READY_INTERVAL" }, dispatchState: { S: "PENDING" }, generation: { S: "0" }, dueAtMs: { N: String(now) },
      failureCount: { N: "0" }, pendingShard: { S: shardFor(readyEventId) }, pendingDueAtMs: { N: String(now) },
      payloadJson: { S: JSON.stringify({ version: 1, eventId: readyEventId, kind: "READY_INTERVAL", readyId: "r", revision: "1", campaignShard: "c", readyKey: "00000000000000000001" }) } } }));
    await outboxStream({ Records: [streamRecord(await eventRow(readyEventId), "5")] });
    await runOutboxRepair({ store: outbox, sender, shardCount: 16, pageSize: 50, maxPagesPerShard: 1, leaseMs: 10_000 });
    const readyAfter = await eventRow(readyEventId);
    assert.equal(readyAfter.dispatchState.S, "PENDING");
    assert.equal(readyAfter.pendingShard.S, shardFor(readyEventId));
  } finally {
    await Promise.all(Object.values(tableNames).map(async TableName => {
      try { await client.send(new DeleteTableCommand({ TableName })); } catch (error) {
        if ((error as { name?: string }).name !== "ResourceNotFoundException") throw error;
      }
    }));
    client.destroy();
  }
});
