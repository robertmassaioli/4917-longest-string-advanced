import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoContributionStore } from "./dynamo-contribution-store.ts";
import { ContributionService } from "../../shared/contribution.ts";

type Environment = Record<string, string | undefined>;
const required = (env: Environment, key: string): string => {
  const value = env[key]?.trim();
  if (!value) throw new Error(`missing required environment variable ${key}`);
  return value;
};

/** One invocation advances the resumable projection by at most the store's bounded batch. */
export function createContributionSnapshotHandler(options: { contributions: ContributionService; clock?: () => number }) {
  return async () => {
    const snapshot = await options.contributions.refreshSnapshot({ nowMs: (options.clock ?? Date.now)(), limit: 100 });
    return { refreshedAtMs: snapshot.refreshedAtMs, rowCount: snapshot.rows.length };
  };
}

export function contributionSnapshotTablesFromEnvironment(env: Environment) {
  return {
    ledger: required(env, "CONTRIBUTION_LEDGER_TABLE"),
    aliases: required(env, "CONTRIBUTION_ALIASES_TABLE"),
    identityLinks: required(env, "CONTRIBUTION_IDENTITY_LINKS_TABLE"),
    suppressed: required(env, "CONTRIBUTION_SUPPRESSED_TABLE"),
    snapshots: required(env, "CONTRIBUTION_SNAPSHOTS_TABLE"),
    snapshotBuild: required(env, "CONTRIBUTION_SNAPSHOT_BUILD_TABLE"),
  };
}

let handler: (() => Promise<unknown>) | undefined;
export async function contributionSnapshotHandler(): Promise<unknown> {
  handler ??= createContributionSnapshotHandler({
    contributions: new ContributionService(new DynamoContributionStore({
      client: new DynamoDBClient({}), tables: contributionSnapshotTablesFromEnvironment(process.env),
    })),
  });
  return handler();
}
