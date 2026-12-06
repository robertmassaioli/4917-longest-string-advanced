import { DynamoDBClient, PutItemCommand } from "@aws-sdk/client-dynamodb";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:https";

type Campaign = { campaignId: string; length: number; evaluator: { semanticsRevision: string; buildId: string } };
const client = new DynamoDBClient({});

/** CloudFormation custom resource that idempotently seeds immutable campaign definitions. */
export async function handler(event: any): Promise<void> {
  let status = "SUCCESS", reason = "campaign bootstrap complete", physicalId = event.PhysicalResourceId ?? `${event.StackId}/guest-campaigns`;
  try {
    if (event.RequestType !== "Delete") {
      const path = process.env.CAMPAIGNS_FILE;
      const expected = process.env.CAMPAIGNS_SHA256;
      const table = process.env.CAMPAIGNS_TABLE;
      if (!path || !expected || !table) throw new Error("campaign bootstrap configuration is incomplete");
      const json = readFileSync(path, "utf8");
      if (Buffer.byteLength(json) > 4096 || createHash("sha256").update(json).digest("hex") !== expected)
        throw new Error("campaign asset size or digest is invalid");
      const campaigns = JSON.parse(json) as Campaign[];
      for (const campaign of campaigns) await client.send(new PutItemCommand({ TableName: table,
        Item: { campaignId: { S: campaign.campaignId }, length: { N: String(campaign.length) },
          semanticsRevision: { S: campaign.evaluator.semanticsRevision }, buildId: { S: campaign.evaluator.buildId } },
        ConditionExpression: "attribute_not_exists(campaignId) OR (#length = :length AND #semantics = :semantics AND #build = :build)",
        ExpressionAttributeNames: { "#length": "length", "#semantics": "semanticsRevision", "#build": "buildId" },
        ExpressionAttributeValues: { ":length": { N: String(campaign.length) }, ":semantics": { S: campaign.evaluator.semanticsRevision },
          ":build": { S: campaign.evaluator.buildId } } }));
    }
  } catch (error) { status = "FAILED"; reason = String((error as Error)?.message ?? error).slice(0, 1000); }
  const body = JSON.stringify({ Status: status, Reason: reason, PhysicalResourceId: physicalId,
    StackId: event.StackId, RequestId: event.RequestId, LogicalResourceId: event.LogicalResourceId, NoEcho: true, Data: {} });
  await new Promise<void>((resolve, reject) => {
    const target = new URL(event.ResponseURL);
    const req = request(target, { method: "PUT", headers: { "content-type": "", "content-length": Buffer.byteLength(body) } }, response => {
      response.resume(); response.on("end", () => response.statusCode && response.statusCode < 300 ? resolve() : reject(new Error(`CloudFormation response returned ${response.statusCode}`)));
    });
    req.on("error", reject); req.end(body);
  });
}
