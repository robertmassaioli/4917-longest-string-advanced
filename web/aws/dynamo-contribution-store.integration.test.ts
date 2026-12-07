import assert from "node:assert/strict";
import test from "node:test";
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, GetItemCommand, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { ContributionService, type ContributionEvidence } from "../../shared/contribution.ts";
import { DynamoContributionStore, type DynamoContributionTables } from "./dynamo-contribution-store.ts";

const endpoint = process.env.DYNAMODB_LOCAL_ENDPOINT;
if (endpoint && !new Set(["127.0.0.1", "localhost", "::1"]).has(new URL(endpoint).hostname)) throw new Error("DYNAMODB_LOCAL_ENDPOINT must resolve to loopback");

test("DynamoDB Local contribution ledger, snapshots, retries and suppression", { skip: !endpoint }, async () => {
  const client = new DynamoDBClient({ endpoint, region: "us-east-1", credentials: { accessKeyId: "local", secretAccessKey: "local" } });
  const suffix = `contributions-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const tables: DynamoContributionTables = { ledger:`${suffix}-ledger`,aliases:`${suffix}-aliases`,identityLinks:`${suffix}-links`,
    suppressed:`${suffix}-suppressed`,snapshots:`${suffix}-snapshots`,snapshotBuild:`${suffix}-build` };
  const schemas = [[tables.ledger,"eventKey"],[tables.aliases,"accountId"],[tables.identityLinks,"identityKey"],[tables.suppressed,"identityKey"],
    [tables.snapshots,"snapshotKey"],[tables.snapshotBuild,"buildKey"]] as const;
  try {
    await Promise.all(schemas.map(([TableName,key])=>client.send(new CreateTableCommand({TableName,BillingMode:"PAY_PER_REQUEST",
      AttributeDefinitions:[{AttributeName:key,AttributeType:"S"}],KeySchema:[{AttributeName:key,KeyType:"HASH"}]}))));
    await Promise.all(schemas.map(([TableName])=>waitUntilTableExists({client,maxWaitTime:30},{TableName})));
    const store=new DynamoContributionStore({client,tables}); const service=new ContributionService(store,{acceptedAssurancePolicyVersions:["assurance-v2"]});
    const now=1_800_000_000_000; const evidence:ContributionEvidence={eventId:"source-1",creditUnitId:"unit-1",jobId:"job-1",executionId:"exec-1",
      contributor:{kind:"guest",guestId:"guest-private"},category:"search",occurredAtMs:now,assignedWeightVersion:"benchmark-v1",assignedAmount:"9007199254740993",
      assurancePolicyVersion:"assurance-v2",assuranceEvidenceRefs:["replay:evidence-1"]};
    assert.equal(await service.award(evidence,"ledger-1"),"awarded");
    assert.equal(await service.award(evidence,"ledger-1"),"already-awarded");
    await assert.rejects(service.award({...evidence,eventId:"split-source",jobId:"split-child"},"ledger-split"),/conflict/i);
    await assert.rejects(service.award({...evidence,jobId:"changed-job"},"ledger-1"),/conflict/i);
    await store.linkGuestToAccount("guest-private","acct-private"); await service.setAlias("acct-private","Visible Alias",true);
    const publicSnapshot=await service.refreshSnapshot({nowMs:now+100,limit:10});
    assert.deepEqual(publicSnapshot.rows,[{rank:1,alias:"Visible Alias",lifetime:{search:"9007199254740993",validation:"0",total:"9007199254740993"},
      last30Days:{search:"9007199254740993",validation:"0",total:"9007199254740993"}}]);
    assert.deepEqual(await service.readSnapshot(10),publicSnapshot);
    assert.equal(JSON.stringify(publicSnapshot).includes("guest-private"),false);
    await service.setAlias("acct-private","Visible Alias",false);
    assert.equal(await service.readSnapshot(10),undefined,"opt-out immediately invalidates the published alias");
    await service.setAlias("acct-private","Visible Alias",true);
    await service.refreshSnapshot({nowMs:now+200,limit:10});
    await service.suppressContributor({kind:"account",accountId:"acct-private"});
    assert.equal(await service.readSnapshot(10),undefined,"deletion immediately invalidates the public snapshot");
    await assert.rejects(service.setAlias("acct-private","Reappeared",true));
  } finally {
    await Promise.all(schemas.map(async ([TableName])=>{try{await client.send(new DeleteTableCommand({TableName}));}catch(error){if((error as any)?.name!=="ResourceNotFoundException")throw error;}}));
    client.destroy();
  }
});
