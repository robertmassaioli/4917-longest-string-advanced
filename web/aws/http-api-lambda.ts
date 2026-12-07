import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { Campaign } from "../../coordinator/core/contracts.ts";
import { createGuestApiComposition, validateGuestApiConfig, type GuestApiConfig } from "./guest-api-composition.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AccountProvider } from "../../shared/account.ts";
import type { OAuthClientConfig } from "../../shared/account-login.ts";

type Environment = Record<string, string | undefined>;
const required = (env: Environment, key: string): string => {
  const value = env[key];
  if (!value?.trim()) throw new Error(`missing required environment variable ${key}`);
  return value.trim();
};
const positiveInteger = (env: Environment, key: string, fallback?: number, max = Number.MAX_SAFE_INTEGER): number => {
  const raw = env[key];
  if (raw === undefined && fallback !== undefined) return fallback;
  if (!raw || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) > max)
    throw new Error(`${key} must be a positive safe integer no greater than ${max}`);
  return Number(raw);
};
function providerConfig(env: Environment, name: "GOOGLE" | "GITHUB"): OAuthClientConfig | undefined {
  const clientId = env[`${name}_CLIENT_ID`]?.trim(), clientSecret = env[`${name}_CLIENT_SECRET`]?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

/** Parse the complete public API configuration before creating any handlers. */
export function loadGuestApiConfig(env: Environment): GuestApiConfig {
  const campaignPath = required(env, "CAMPAIGNS_FILE");
  const campaignJson = readFileSync(campaignPath, "utf8");
  if (Buffer.byteLength(campaignJson) > 4096) throw new RangeError("campaign configuration asset exceeds 4 KiB");
  const expectedDigest = required(env, "CAMPAIGNS_SHA256");
  const actualDigest = createHash("sha256").update(campaignJson).digest("hex");
  if (!/^[a-f0-9]{64}$/.test(expectedDigest) || actualDigest !== expectedDigest)
    throw new Error("campaign configuration digest does not match the packaged asset");
  let campaigns: Campaign[];
  try { campaigns = JSON.parse(campaignJson) as Campaign[]; }
  catch { throw new TypeError("campaign configuration asset must contain a JSON array"); }
  const table = (key: string) => required(env, `${key}_TABLE`);
  const index = (key: string) => required(env, `${key}_INDEX`);
  const config: GuestApiConfig = {
    publicOrigin: required(env, "PUBLIC_ORIGIN"),
    tables: { accounts: table("ACCOUNTS"), accountSessions: table("ACCOUNT_SESSIONS"), guestAccountClaims: table("GUEST_ACCOUNT_CLAIMS"),
      oauthLoginAttempts: table("OAUTH_LOGIN_ATTEMPTS"), guests: table("GUESTS"), guestSessions: table("GUEST_SESSIONS"), campaigns: table("CAMPAIGNS"), runs: table("RUNS"),
      contributionIdentityLinks: table("CONTRIBUTION_IDENTITY_LINKS"), contributionSnapshots: table("CONTRIBUTION_SNAPSHOTS"),
      contributionLedger: table("CONTRIBUTION_LEDGER"), contributionAliases: table("CONTRIBUTION_ALIASES"),
      contributionSuppressed: table("CONTRIBUTION_SUPPRESSED"), contributionSnapshotBuild: table("CONTRIBUTION_SNAPSHOT_BUILD"),
      allocationShards: table("ALLOCATION_SHARDS"), readyIntervals: table("READY_INTERVALS"), jobs: table("JOBS"),
      leaseRequests: table("LEASE_REQUESTS"), outbox: table("OUTBOX"), leaseRenewals: table("LEASE_RENEWALS"),
      returnedJobs: table("RETURNED_JOBS"), receipts: table("RECEIPTS"), reportedCoverage: table("REPORTED_COVERAGE"),
      verificationPlans: table("VERIFICATION_PLANS"), verificationClaims: table("VERIFICATION_CLAIMS"), replayJobs: table("REPLAY_JOBS") },
    indexes: { jobsByRun: index("JOBS_BY_RUN"), jobsByLeaseDue: index("JOBS_BY_LEASE_DUE"), receiptsByRun: index("RECEIPTS_BY_RUN"),
      evidenceByRun: index("EVIDENCE_BY_RUN"), claimsBySubmission: index("CLAIMS_BY_SUBMISSION"),
      verificationPlanPending: index("VERIFICATION_PLAN_PENDING") },
    campaigns,
    leasePolicy: { leaseDurationMs: positiveInteger(env, "LEASE_DURATION_MS", 120_000, 86_400_000),
      leaseRenewalIntervalMs: positiveInteger(env, "LEASE_RENEWAL_INTERVAL_MS", 40_000, 86_399_999),
      maxCandidatesPerUnit: required(env, "MAX_CANDIDATES_PER_UNIT"),
      maxOutstandingUnits: positiveInteger(env, "MAX_OUTSTANDING_UNITS", 2, 100),
      maxOutstandingCandidates: required(env, "MAX_OUTSTANDING_CANDIDATES") },
    allocationChunkCandidates: env.ALLOCATION_CHUNK_CANDIDATES?.trim() || "68719476736",
  };
  config.tables.betterAuth = table("BETTER_AUTH");
  config.tables.betterAuthAccountMappings = table("BETTER_AUTH_ACCOUNT_MAPPINGS");
  const emailAuthEnabled = env.EMAIL_AUTH_ENABLED ?? "false";
  if (emailAuthEnabled !== "true" && emailAuthEnabled !== "false") throw new Error("EMAIL_AUTH_ENABLED must be true or false");
  if (emailAuthEnabled === "true") {
    const smtpUser = env.SMTP_USER?.trim(), smtpPassword = env.SMTP_PASSWORD;
    if (!!smtpUser !== !!smtpPassword) throw new Error("SMTP_USER and SMTP_PASSWORD must be configured together");
    config.emailAuth = { secret: required(env, "BETTER_AUTH_SECRET"), emailFrom: required(env, "EMAIL_FROM"),
      smtpHost: required(env, "SMTP_HOST"), smtpPort: positiveInteger(env, "SMTP_PORT", 587, 65_535),
      ...(smtpUser ? { smtpUser, smtpPassword } : {}) };
  }
  const google = providerConfig(env, "GOOGLE"), github = providerConfig(env, "GITHUB");
  if (google || github) config.providers = { ...(google ? { google } : {}), ...(github ? { github } : {}) } as Partial<Record<AccountProvider, OAuthClientConfig>>;
  validateGuestApiConfig(config);
  return config;
}

let composition: ReturnType<typeof createGuestApiComposition> | undefined;

/**
 * HTTP API Lambda entrypoint routed by guest-api-template.yaml. That SAM slice
 * provisions the API, composition tables/indexes, campaign bootstrap, and IAM;
 * ingestion, planning, and outbox delivery consumers remain separate work.
 */
export async function guestApiHandler(event: unknown, context?: unknown): Promise<unknown> {
  // Defer environment validation/client construction until invocation so this
  // module remains importable by tests and build tooling without deployment env.
  composition ??= createGuestApiComposition({ client: new DynamoDBClient({}), config: loadGuestApiConfig(process.env) });
  return composition.handler(event, context);
}
