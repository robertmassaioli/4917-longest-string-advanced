import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, PutItemCommand, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { canonicalUnitResultBytes, parseCanonicalUnitResult } from "../shared/domain.ts";
import { createGuestApiComposition, type GuestApiConfig } from "./guest-api-composition.ts";

const endpoint = process.env.DYNAMODB_LOCAL_ENDPOINT;
const template = JSON.parse(readFileSync(new URL("./guest-api-template.yaml", import.meta.url), "utf8"));
const asset = JSON.parse(readFileSync(new URL("./guest-campaigns.json", import.meta.url), "utf8"));
const campaign = asset[0];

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
    const tables = { guests: tableNames.GuestsTable, guestSessions: tableNames.GuestSessionsTable, campaigns: tableNames.CampaignsTable,
      runs: tableNames.RunsTable, allocationShards: tableNames.AllocationShardsTable, readyIntervals: tableNames.ReadyIntervalsTable,
      jobs: tableNames.JobsTable, leaseRequests: tableNames.LeaseRequestsTable, outbox: tableNames.OutboxTable,
      leaseRenewals: tableNames.LeaseRenewalsTable, returnedJobs: tableNames.ReturnedJobsTable, receipts: tableNames.ReceiptsTable,
      reportedCoverage: tableNames.ReportedCoverageTable, verificationPlans: tableNames.VerificationPlansTable,
      verificationClaims: tableNames.VerificationClaimsTable, replayJobs: tableNames.ReplayJobsTable };
    await client.send(new PutItemCommand({ TableName: tables.campaigns, Item: { campaignId: { S: campaign.campaignId },
      length: { N: String(campaign.length) }, semanticsRevision: { S: campaign.evaluator.semanticsRevision }, buildId: { S: campaign.evaluator.buildId } } }));
    const config: GuestApiConfig = { publicOrigin: "https://local.example", tables,
      indexes: { jobsByRun: "by-run", jobsByLeaseDue: "by-lease-due", receiptsByRun: "by-run", evidenceByRun: "by-run",
        claimsBySubmission: "by-submission", verificationPlanPending: "pending-index" }, campaigns: asset,
      leasePolicy: { leaseDurationMs: 60_000, leaseRenewalIntervalMs: 20_000, maxCandidatesPerUnit: "2",
        maxOutstandingUnits: 2, maxOutstandingCandidates: "4" }, allocationChunkCandidates: "4" };
    let nextId = 0, nextToken = 0;
    const composition = createGuestApiComposition({ client, config, clock: () => 1_800_000_000_000,
      idFactory: () => `local-${++nextId}`, tokenFactory: () => String(++nextToken).padStart(86, "t") });
    const event = (method: string, rawPath: string, headers: Record<string, string> = {}, body?: unknown) => ({
      requestContext: { http: { method } }, rawPath,
      headers: { host: "local.example", origin: config.publicOrigin, "x-forwarded-proto": "https", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const session = await composition.handler(event("POST", "/api/guest-session"));
    const cookie = session.headers["set-cookie"].split(";", 1)[0];
    const runResponse = await composition.handler(event("POST", "/api/runs", { cookie }, { campaignId: campaign.campaignId, candidateAllowance: "2" }));
    assert.equal(runResponse.statusCode, 201, runResponse.body);
    const runId = JSON.parse(runResponse.body).run.runId;
    const leaseResponse = await composition.handler(event("POST", `/api/runs/${runId}/lease`, { cookie }, { requestId: "local-request", requestedCandidates: "2" }));
    assert.equal(leaseResponse.statusCode, 200, leaseResponse.body);
    const assignment = JSON.parse(leaseResponse.body).assignment;
    const unit = parseCanonicalUnitResult({ protocolVersion: 1, kind: "unit-result", jobId: assignment.jobId,
      campaignId: assignment.campaignId, runId, length: assignment.length, interval: assignment.interval,
      leaseGeneration: assignment.lease.generation, evaluator: assignment.evaluator,
      outcomes: { halted: "1", cycled: "0", pruned: "0", errors: "0" }, bestScore: null, winners: [] }, assignment);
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
  } finally {
    await Promise.all(Object.values(tableNames).map(async TableName => {
      try { await client.send(new DeleteTableCommand({ TableName })); } catch (error) {
        if ((error as { name?: string }).name !== "ResourceNotFoundException") throw error;
      }
    }));
    client.destroy();
  }
});
