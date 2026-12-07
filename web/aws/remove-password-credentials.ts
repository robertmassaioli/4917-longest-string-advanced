import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

const tableName = process.env.BETTER_AUTH_TABLE?.trim();
if (!tableName) throw new Error("Set BETTER_AUTH_TABLE to the Better Auth DynamoDB table.");
if (process.argv.includes("--help")) {
  console.log("Scan BETTER_AUTH_TABLE and remove password hashes from Better Auth account records. Uses the AWS profile/role selected by the SDK.");
  process.exit(0);
}
if (!process.argv.includes("--apply")) throw new Error("This migration changes stored records. Review the target table, then rerun with --apply.");

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
let lastKey: Record<string, unknown> | undefined;
let scanned = 0;
let updated = 0;
try {
  do {
    const page = await client.send(new ScanCommand({ TableName: tableName, ExclusiveStartKey: lastKey,
      ProjectionExpression: "pk, sk, #model, #password, entity", ExpressionAttributeNames: { "#model": "model", "#password": "password" } }));
    for (const item of page.Items ?? []) {
      scanned++;
      const entity = item.entity as Record<string, unknown> | undefined;
      if (item.model !== "account" || (item.password === undefined && entity?.password === undefined)) continue;
      const removePaths = [
        ...(item.password === undefined ? [] : ["#password"]),
        ...(entity?.password === undefined ? [] : ["#entity.#password"]),
      ];
      const expressionNames = {
        ...(item.password === undefined ? {} : { "#password": "password" }),
        ...(entity?.password === undefined ? {} : { "#entity": "entity", "#password": "password" }),
      };
      await client.send(new UpdateCommand({ TableName: tableName, Key: { pk: item.pk, sk: item.sk },
        UpdateExpression: `REMOVE ${removePaths.join(", ")}`,
        ExpressionAttributeNames: expressionNames }));
      updated++;
    }
    lastKey = page.LastEvaluatedKey;
  } while (lastKey);
  console.log(`Scanned ${scanned} Better Auth records; removed stored password hashes from ${updated} account records.`);
} finally { client.destroy(); }
