import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

const template = JSON.parse(readFileSync(new URL("./guest-api-template.yaml", import.meta.url), "utf8"));

test("guest API SAM template routes HTTP API v2 to the composition Lambda", () => {
  const api = template.Resources.GuestHttpApi;
  const fn = template.Resources.GuestApiFunction;
  assert.equal(api.Type, "AWS::Serverless::HttpApi");
  assert.equal(fn.Type, "AWS::Serverless::Function");
  assert.equal(fn.Properties.Handler, "http-api-lambda.guestApiHandler");
  assert.equal(fn.Properties.Events.CatchAll.Properties.PayloadFormatVersion, "2.0");
  assert.equal(fn.Properties.Events.Root.Properties.PayloadFormatVersion, "2.0");
  assert.equal(fn.Properties.Events.CatchAll.Properties.ApiId.Ref, "GuestHttpApi");
  assert.equal(fn.Properties.Environment.Variables.PUBLIC_ORIGIN.Ref, "PublicOrigin");
  assert.deepEqual(api.Properties.CorsConfiguration.AllowOrigins, [{ Ref: "PublicOrigin" }]);
});

test("all composition tables and GSI key schemas are provisioned at bounded pilot capacity", () => {
  const tables = Object.entries(template.Resources).filter(([, value]: [string, any]) => value.Type === "AWS::DynamoDB::Table");
  assert.equal(tables.length, 29);
  for (const [name, value] of tables as [string, any][]) {
    const properties = value.Properties;
    assert.equal(value.DeletionPolicy, "Retain", name);
    assert.equal(properties.BillingMode, "PROVISIONED", name);
    assert.deepEqual(properties.ProvisionedThroughput, name === "BetterAuthTable"
      ? { ReadCapacityUnits: 5, WriteCapacityUnits: 5 }
      : { ReadCapacityUnits: 1, WriteCapacityUnits: 1 }, name);
    for (const index of properties.GlobalSecondaryIndexes ?? [])
      assert.deepEqual(index.ProvisionedThroughput, { ReadCapacityUnits: 1, WriteCapacityUnits: 1 }, `${name}/${index.IndexName}`);
  }
  const keys = (name: string) => template.Resources[name].Properties.GlobalSecondaryIndexes.map((i: any) => [i.IndexName, ...i.KeySchema.map((k: any) => k.AttributeName)]);
  assert.deepEqual(keys("JobsTable"), [["by-run", "statusRunId", "statusJobSortKey"], ["by-lease-due", "leaseDueShard", "leaseDueAtMs"]]);
  assert.deepEqual(keys("ReceiptsTable"), [["by-run", "receiptRunId", "receiptSortKey"], ["pending-ingestion-index", "ingestPendingShard", "ingestPendingDueAtMs"]]);
  assert.deepEqual(keys("ReportedCoverageTable"), [["by-run", "evidenceRunId", "evidenceSortKey"]]);
  assert.deepEqual(keys("VerificationPlansTable"), [["pending-index", "pendingShard", "pendingDueAtMs"]]);
  assert.deepEqual(keys("VerificationClaimsTable"), [["by-submission", "submissionId", "winnerSortKey"]]);
  assert.deepEqual(keys("ReplayJobsTable"), [["pending-index", "pendingShard", "pendingDueAtMs"]]);
  assert.deepEqual(keys("OutboxTable"), [["pending-index", "pendingShard", "pendingDueAtMs"]]);
  assert.equal(template.Resources.OutboxTable.Properties.StreamSpecification.StreamViewType, "NEW_IMAGE");
});

test("result pipeline routes only supported outbox kinds and bounds every queue consumer", () => {
  const stream = template.Resources.OutboxStreamFunction.Properties.Events.OutboxInsert.Properties;
  const filter = JSON.parse(stream.FilterCriteria.Filters[0].Pattern);
  assert.deepEqual(filter.eventName, ["INSERT"]);
  assert.deepEqual(filter.dynamodb.NewImage.kind.S, ["INGEST_SUBMISSION", "EXPAND_VERIFICATION_PLAN", "RUN_WINNER_REPLAY"]);
  assert.equal(template.Resources.ResultsQueue.Properties.RedrivePolicy.deadLetterTargetArn["Fn::GetAtt"][0], "ResultsDlq");
  assert.equal(template.Resources.PlannerQueue.Properties.RedrivePolicy.deadLetterTargetArn["Fn::GetAtt"][0], "PlannerDlq");
  assert.equal(template.Resources.ReplayQueue.Properties.RedrivePolicy.deadLetterTargetArn["Fn::GetAtt"][0], "ReplayDlq");
  assert.equal(template.Resources.IngestionFunction.Properties.Events.Results.Properties.BatchSize, 10);
  assert.equal(template.Resources.PlannerFunction.Properties.Events.Planner.Properties.BatchSize, 5);
  assert.equal(template.Resources.ReplayFunction.Properties.Events.Replay.Properties.BatchSize, 1);
  for (const id of ["IngestionFunction", "PlannerFunction", "ReplayFunction", "OutboxStreamFunction", "OutboxRepairFunction", "IngestionRepairFunction", "PlannerRepairFunction", "ReplayRepairFunction"]) {
    assert.ok(template.Resources[id].Properties.ReservedConcurrentExecutions > 0, id);
    assert.equal(template.Resources[`${id}LogGroup`].Properties.RetentionInDays, 30, id);
  }
  assert.equal(template.Resources.CheckpointBucket.DeletionPolicy, "Retain");
  assert.equal(template.Resources.CheckpointBucket.Properties.PublicAccessBlockConfiguration.BlockPublicPolicy, true);
});

test("campaign bootstrap and API config use the bounded digest-checked packaged asset", () => {
  const asset = readFileSync(new URL("./guest-campaigns.json", import.meta.url));
  const digest = createHash("sha256").update(asset).digest("hex");
  assert.ok(asset.byteLength <= 4096);
  assert.equal(template.Parameters.CampaignConfigSha256.Default, digest);
  assert.equal(template.Resources.GuestApiFunction.Properties.Environment.Variables.CAMPAIGNS_SHA256.Ref, "CampaignConfigSha256");
  assert.equal(template.Resources.GuestCampaignBootstrap.Properties.CampaignConfigSha256.Ref, "CampaignConfigSha256");
  assert.equal(template.Resources.GuestCampaignBootstrapFunction.Properties.Environment.Variables.CAMPAIGNS_TABLE.Ref, "CampaignsTable");
});

test("API IAM only grants required DynamoDB operations against provisioned table and index ARNs", () => {
  const statements = template.Resources.GuestApiRole.Properties.Policies[0].PolicyDocument.Statement;
  assert.equal(statements.length, 2);
  const statement = statements[0];
  assert.equal(statement.Effect, "Allow");
  assert.equal(statement.Resource.length, 35);
  assert.ok(statement.Action.includes("dynamodb:TransactWriteItems"));
  assert.ok(statement.Action.every((action: string) => action.startsWith("dynamodb:")));
  assert.ok(statement.Resource.every((resource: unknown) => typeof resource === "object"));
  assert.deepEqual(statements[1].Action, ["dynamodb:Scan"]);
  assert.deepEqual(statements[1].Resource.map((resource: any) => resource["Fn::GetAtt"][0]), ["ContributionLedgerTable", "ContributionSnapshotBuildTable"]);
  for (const [name, key] of [["AccountsTable", "providerKey"], ["AccountSessionsTable", "tokenHash"], ["OAuthLoginAttemptsTable", "stateHash"], ["GuestAccountClaimsTable", "claimKey"],
    ["BetterAuthAccountMappingsTable", "betterAuthUserId"],
    ["ContributionLedgerTable", "eventKey"], ["ContributionAliasesTable", "accountId"], ["ContributionIdentityLinksTable", "identityKey"],
    ["ContributionSuppressedTable", "identityKey"], ["ContributionSnapshotsTable", "snapshotKey"], ["ContributionSnapshotBuildTable", "buildKey"]]) {
    const table = template.Resources[name];
    assert.equal(table.DeletionPolicy, "Retain");
    assert.deepEqual(table.Properties.KeySchema, [{ AttributeName: key, KeyType: "HASH" }]);
    assert.ok(statement.Resource.some((resource: any) => resource["Fn::GetAtt"][0] === name), `${name} is scoped into the API role`);
  }
  assert.deepEqual(template.Resources.BetterAuthTable.Properties.KeySchema,
    [{ AttributeName: "pk", KeyType: "HASH" }, { AttributeName: "sk", KeyType: "RANGE" }]);
  assert.deepEqual(template.Resources.OAuthLoginAttemptsTable.Properties.TimeToLiveSpecification,
    { AttributeName: "ttlEpochSeconds", Enabled: true });
  assert.equal(template.Parameters.GoogleClientSecret.NoEcho, true);
  assert.equal(template.Parameters.GitHubClientSecret.NoEcho, true);
  assert.deepEqual(template.Resources.GuestAccountClaimsTable.Properties.GlobalSecondaryIndexes.map((index: any) => [
    index.IndexName, ...index.KeySchema.map((key: any) => key.AttributeName), index.Projection.ProjectionType,
  ]), [["by-account", "accountId", "claimKey", "KEYS_ONLY"]]);
  assert.deepEqual(template.Resources.GuestAccountClaimsTable.Properties.GlobalSecondaryIndexes[0].ProvisionedThroughput,
    { ReadCapacityUnits: 1, WriteCapacityUnits: 1 });
  assert.ok(statement.Resource.some((resource: any) => resource["Fn::Sub"]?.endsWith("/index/by-account")));
});

test("scheduled contribution snapshot refresh has isolated bounded execution and table-scoped IAM", () => {
  const fn = template.Resources.ContributionSnapshotRefreshFunction;
  const role = template.Resources.ContributionSnapshotRefreshRole;
  assert.equal(fn.Type, "AWS::Serverless::Function");
  assert.equal(fn.Properties.Handler, "contribution-snapshot-handler.contributionSnapshotHandler");
  assert.equal(fn.Properties.ReservedConcurrentExecutions, 1);
  assert.equal(fn.Properties.Events.ScheduledRefresh.Properties.Schedule, "rate(1 minute)");
  const statements = role.Properties.Policies[0].PolicyDocument.Statement;
  assert.deepEqual(statements[0].Action, ["dynamodb:Scan"]);
  assert.deepEqual(statements[0].Resource.map((resource: any) => resource["Fn::GetAtt"][0]), ["ContributionLedgerTable", "ContributionSnapshotBuildTable"]);
  assert.ok(statements.every((statement: any) => statement.Resource.every((resource: any) =>
    ["ContributionLedgerTable", "ContributionAliasesTable", "ContributionIdentityLinksTable", "ContributionSuppressedTable",
      "ContributionSnapshotsTable", "ContributionSnapshotBuildTable"].includes(resource["Fn::GetAtt"][0]))));
});
