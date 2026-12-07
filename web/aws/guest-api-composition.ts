import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { Campaign } from "../../coordinator/core/contracts.ts";
import { DynamoApplicationPort } from "./dynamo-application-port.ts";
import { DynamoGuestRunStore } from "./dynamo-guest-run-store.ts";
import { DynamoRangeLeaseStore } from "./dynamo-range-lease-store.ts";
import { DynamoRunLifecycleStore } from "./dynamo-run-lifecycle-store.ts";
import { DynamoReceiptStore } from "./dynamo-receipt-store.ts";
import { DynamoIngestionStore } from "./dynamo-ingestion-store.ts";
import { DynamoRunReadModel } from "./dynamo-run-read-model.ts";
import { createGuestRunApiGatewayHandler } from "./guest-run-api-gateway.ts";
import { AccountService, type AccountProvider } from "../../shared/account.ts";
import { AccountLoginService, type OAuthClientConfig } from "../../shared/account-login.ts";
import { DynamoAccountStore } from "./dynamo-account-store.ts";
import { DynamoContributionStore } from "./dynamo-contribution-store.ts";
import { ContributionService } from "../../shared/contribution.ts";
import { createAwsEmailAuth } from "./email-auth.ts";

export interface GuestApiTables {
  accounts: string; accountSessions: string; guestAccountClaims: string; oauthLoginAttempts: string;
  contributionIdentityLinks: string; contributionSnapshots: string;
  contributionLedger: string; contributionAliases: string; contributionSuppressed: string; contributionSnapshotBuild: string;
  guests: string; guestSessions: string; campaigns: string; runs: string; allocationShards: string; readyIntervals: string;
  jobs: string; leaseRequests: string; outbox: string; leaseRenewals: string; returnedJobs: string; receipts: string;
  reportedCoverage: string; verificationPlans: string; verificationClaims: string; replayJobs: string;
  betterAuth?: string; betterAuthAccountMappings?: string;
}
export interface GuestApiIndexes {
  jobsByRun: string; jobsByLeaseDue: string; receiptsByRun: string; evidenceByRun: string;
  claimsBySubmission: string; verificationPlanPending: string;
}
export interface GuestApiConfig {
  publicOrigin: string;
  tables: GuestApiTables;
  indexes: GuestApiIndexes;
  campaigns: Campaign[];
  leasePolicy: { leaseDurationMs: number; leaseRenewalIntervalMs: number; maxCandidatesPerUnit: string;
    maxOutstandingUnits: number; maxOutstandingCandidates: string };
  allocationChunkCandidates?: string;
  /** Test/deployment override; production defaults to the fixed sixteen-shard layout. */
  allocationShardCount?: number;
  providers?: Partial<Record<AccountProvider, OAuthClientConfig>>;
  emailAuth?: { secret: string; emailFrom: string; smtpHost: string; smtpPort: number; smtpUser?: string; smtpPassword?: string };
}
export interface GuestApiCompositionOptions {
  client: { send(command: unknown): Promise<any> };
  config: GuestApiConfig;
  clock?: () => number;
  idFactory?: () => string;
  tokenFactory?: () => string;
}

/** Constructs the real Dynamo adapters and the cookie-authenticated HTTP API composition. */
export function createGuestApiComposition(options: GuestApiCompositionOptions) {
  const { client, config } = options;
  const guests = new DynamoGuestRunStore({ client, tables: { guests: config.tables.guests, guestSessions: config.tables.guestSessions,
    campaigns: config.tables.campaigns, runs: config.tables.runs }, clock: options.clock });
  const accountStore = new DynamoAccountStore({ client, tables: { accounts: config.tables.accounts, accountSessions: config.tables.accountSessions,
    guestAccountClaims: config.tables.guestAccountClaims, guests: config.tables.guests, oauthLoginAttempts: config.tables.oauthLoginAttempts,
    contributionIdentityLinks: config.tables.contributionIdentityLinks, contributionSnapshots: config.tables.contributionSnapshots,
    ...(config.tables.betterAuthAccountMappings ? { betterAuthAccountMappings: config.tables.betterAuthAccountMappings } : {}) }, clock: options.clock });
  const accounts = new AccountService(accountStore, { idFactory: options.idFactory, clock: options.clock });
  const contributionStore = new DynamoContributionStore({ client, tables: { ledger: config.tables.contributionLedger,
    aliases: config.tables.contributionAliases, identityLinks: config.tables.contributionIdentityLinks,
    suppressed: config.tables.contributionSuppressed, snapshots: config.tables.contributionSnapshots,
    snapshotBuild: config.tables.contributionSnapshotBuild } });
  const contributions = new ContributionService(contributionStore);
  const accountLogin = new AccountLoginService({ store: accountStore, accounts,
    config: { publicOrigin: config.publicOrigin, ...config.providers }, clock: options.clock });
  const emailAuth = config.emailAuth && config.tables.betterAuth
    ? createAwsEmailAuth({ client: client as DynamoDBClient, tableName: config.tables.betterAuth, ...config.emailAuth,
      publicOrigin: config.publicOrigin, accounts, guestForTokenHash: tokenHash => guests.guestForTokenHash(tokenHash) })
    : undefined;
  const leases = new DynamoRangeLeaseStore({ client, tables: { campaigns: config.tables.campaigns, runs: config.tables.runs,
    allocationShards: config.tables.allocationShards, readyIntervals: config.tables.readyIntervals, jobs: config.tables.jobs,
    leaseRequests: config.tables.leaseRequests, outbox: config.tables.outbox }, clock: options.clock,
    allocationChunkCandidates: config.allocationChunkCandidates, shardCount: config.allocationShardCount, idFactory: options.idFactory });
  const lifecycle = new DynamoRunLifecycleStore({ client, tables: { runs: config.tables.runs, jobs: config.tables.jobs,
    leaseRequests: config.tables.leaseRequests, leaseRenewals: config.tables.leaseRenewals, returnedJobs: config.tables.returnedJobs,
    readyIntervals: config.tables.readyIntervals, outbox: config.tables.outbox }, runPort: guests,
    jobsByRunIndex: config.indexes.jobsByRun, jobsByLeaseDueIndex: config.indexes.jobsByLeaseDue, maxReturnPage: 100, clock: options.clock });
  const receipts = new DynamoReceiptStore({ client, tables: { runs: config.tables.runs, jobs: config.tables.jobs,
    receipts: config.tables.receipts, outbox: config.tables.outbox }, clock: options.clock });
  const ingestion = new DynamoIngestionStore({ client, tables: { runs: config.tables.runs, jobs: config.tables.jobs,
    receipts: config.tables.receipts, reportedCoverage: config.tables.reportedCoverage,
    verificationPlans: config.tables.verificationPlans, verificationClaims: config.tables.verificationClaims,
    replayJobs: config.tables.replayJobs, outbox: config.tables.outbox }, verificationPlanPendingIndex: config.indexes.verificationPlanPending,
    clock: options.clock });
  const reads = new DynamoRunReadModel({ client, tables: { runs: config.tables.runs, receipts: config.tables.receipts,
    reportedCoverage: config.tables.reportedCoverage, verificationClaims: config.tables.verificationClaims,
    replayJobs: config.tables.replayJobs }, receiptsByRunIndex: config.indexes.receiptsByRun,
    evidenceByRunIndex: config.indexes.evidenceByRun, claimsBySubmissionIndex: config.indexes.claimsBySubmission });
  const application = new DynamoApplicationPort({ guestRuns: guests, leases, lifecycle, receipts, ingestion, reads });
  const handler = createGuestRunApiGatewayHandler({ publicOrigin: config.publicOrigin, port: application,
    leasePort: leases, lifecyclePort: lifecycle, receiptStore: receipts, readPort: reads,
    leasePolicy: config.leasePolicy, listCampaigns: () => config.campaigns,
    accountAuth: { login: accountLogin, accounts, guestForTokenHash: tokenHash => guests.guestForTokenHash(tokenHash) },
    ...(emailAuth ? { emailAuth } : {}),
    contributions,
    idFactory: options.idFactory, tokenFactory: options.tokenFactory });
  return { handler, application, stores: { guests, leases, lifecycle, receipts, ingestion, reads, accountStore, contributionStore }, accounts, accountLogin, emailAuth, contributions };
}

export function validateGuestApiConfig(config: GuestApiConfig): void {
  const origin = new URL(config.publicOrigin);
  if (origin.protocol !== "https:" || origin.origin !== config.publicOrigin || origin.pathname !== "/" || origin.search || origin.hash)
    throw new TypeError("PUBLIC_ORIGIN must be an HTTPS origin without path, query, or fragment");
  if (!config.tables || Object.values(config.tables).some(value => value !== undefined && (typeof value !== "string" || !value.trim())))
    throw new TypeError("all DynamoDB table names are required");
  if (!config.indexes || Object.values(config.indexes).some(value => typeof value !== "string" || !value.trim()))
    throw new TypeError("all DynamoDB index names are required");
  const tableNames = Object.values(config.tables).filter((value): value is string => typeof value === "string");
  if (new Set(tableNames).size !== tableNames.length)
    throw new RangeError("DynamoDB table names must be distinct");
  if (config.emailAuth && (config.emailAuth.secret.length < 32 || !config.emailAuth.emailFrom.trim() ||
      !config.emailAuth.smtpHost.trim() || !Number.isSafeInteger(config.emailAuth.smtpPort) || config.emailAuth.smtpPort < 1 || config.emailAuth.smtpPort > 65_535))
    throw new TypeError("email authentication requires a 32-character secret, sender, SMTP host, and valid port");
  if (!Array.isArray(config.campaigns) || config.campaigns.length < 1 || config.campaigns.length > 100)
    throw new RangeError("campaign discovery must contain between 1 and 100 configured campaigns");
  const seen = new Set<string>();
  for (const campaign of config.campaigns) {
    if (!campaign || typeof campaign.campaignId !== "string" || !campaign.campaignId || campaign.campaignId.length > 128 ||
        seen.has(campaign.campaignId) || !Number.isSafeInteger(campaign.length) || campaign.length < 1 || campaign.length > 16 ||
        !campaign.evaluator || typeof campaign.evaluator.semanticsRevision !== "string" || !campaign.evaluator.semanticsRevision ||
        typeof campaign.evaluator.buildId !== "string" || !campaign.evaluator.buildId)
      throw new TypeError("configured campaign entries are invalid or duplicated");
    seen.add(campaign.campaignId);
  }
  const policy = config.leasePolicy;
  if (!policy || !Number.isSafeInteger(policy.leaseDurationMs) || policy.leaseDurationMs < 1 ||
      !Number.isSafeInteger(policy.leaseRenewalIntervalMs) || policy.leaseRenewalIntervalMs < 1 ||
      policy.leaseRenewalIntervalMs >= policy.leaseDurationMs || !Number.isSafeInteger(policy.maxOutstandingUnits) || policy.maxOutstandingUnits < 1)
    throw new RangeError("lease duration, renewal interval, and reservation count must be valid positive integers");
  for (const [key, value] of [["maxCandidatesPerUnit", policy.maxCandidatesPerUnit], ["maxOutstandingCandidates", policy.maxOutstandingCandidates]] as const) {
    if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value) || BigInt(value) < 1n || BigInt(value) > (1n << 64n))
      throw new RangeError(`${key} must be a positive canonical uint64-range decimal string`);
  }
}
