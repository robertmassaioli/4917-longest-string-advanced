import type { HttpBindings } from "@hono/node-server";
import type { Hono } from "hono";
import type { ApplicationPort } from "../../../../../coordinator/core/application-port.ts";
import type { Campaign, SubmissionReceipt } from "../../../../../coordinator/core/contracts.ts";
import type { AccountService } from "../../../../../shared/account.ts";
import type { AccountLoginService } from "../../../../../shared/account-login.ts";
import type { ContributionService } from "../../../../../shared/contribution.ts";
import type { SqliteWinnerReadStore } from "../../stores/winner-read-store.ts";
import type { SqliteContributionStore } from "../../stores/contribution-store.ts";
import type { SqliteNativeDeviceAuth } from "../../auth/native-device-auth.ts";

export interface LocalApiOptions {
  maxRequestBytes?: number;
  maxOutstandingUnitsPerAccount?: number;
  maxOutstandingCandidatesPerAccount?: string;
  idFactory?: () => string;
  staticDirectory?: string;
  /** Exact HTTPS origin exposed by a trusted local tunnel such as ngrok. */
  publicOrigin?: string;
  campaigns?: Campaign[];
  accountAuth?: { accounts: AccountService; loginForOrigin(origin: string): AccountLoginService };
  nativeDeviceAuth?: SqliteNativeDeviceAuth;
  emailAuth?: {
    handler(request: Request): Promise<Response>;
    accountForRequest(headers: Headers): Promise<string | undefined>;
    profileForRequest?(headers: Headers): Promise<{ name: string; email: string } | undefined>;
    devMagicLinksEnabled?: boolean;
    requestDevelopmentMagicLink?(email: string, callbackURL: string, headers: Headers): Promise<string>;
  };
  contributions?: Pick<ContributionService, "readSnapshot" | "readSnapshotMembership" | "readSnapshotWithMembership"> &
    Partial<Pick<ContributionService, "readAlias" | "setAlias">>;
  winnerReads?: Pick<SqliteWinnerReadStore, "readPublic" | "readAccount" | "readCurrentWinners"> &
    Partial<Pick<SqliteWinnerReadStore, "readProfileFinds">>;
  /** Contributor profile pages (Proposal 045). */
  profiles?: Pick<SqliteContributionStore, "readContributorProfile" | "setProfilePrivate" | "readProfilePrivate" | "readEffectiveProfilePrivate">;
  /** Unauthenticated profile reads allowed per client per minute. Defaults to 120. */
  profileReadsPerMinute?: number;
}

export type LocalApiService = ApplicationPort & {
  accountContributionSummary?: (accountId: string, campaignId: string) => AccountContributionSummary | Promise<AccountContributionSummary>;
  listCampaigns?: () => Campaign[] | Promise<Campaign[]>;
  campaignOperationalSummary?: (campaignId: string) => CampaignOperationalSummary | Promise<CampaignOperationalSummary>;
  /** Storage budget, limits and upkeep for the administrator console (Proposal 046). */
  storageOverview?: () => unknown;
  campaignDispatchState?: (campaignId: string) => { paused: boolean; reason: string | null; changedAt: string | null; changedBy: string | null } | undefined;
  setCampaignDispatch?: (input: { campaignId: string; paused: boolean; reason: string; actorAccountId: string }) => unknown;
  readyRangeInventory?: (campaignId: string) => ReadyRangeInventory;
  setReadyRangeTarget?: (input: { campaignId: string; target: number; expectedVersion: number; reason: string; actorAccountId: string }) => unknown;
  generalizedCoveragePage?: (campaignId: string, options?: { limit?: number; cursor?: string }) => unknown;
  generalizedFamilyCandidates?: (input: { campaignId: string; coverageId: string; effectiveLength: number; offset?: string; limit?: number }) => string[];
  listCertifiedEvaluators?: (campaignId: string) => Array<{ semanticsRevision: string; buildId: string; backend: string; platform: string; enabled: boolean; certifiedAt: string }>;
  certifyEvaluator?: (input: { campaignId: string; semanticsRevision: string; buildId: string; backend: string; platform: string; reason: string; actorAccountId: string }) => unknown;
  revokeEvaluator?: (input: { campaignId: string; semanticsRevision: string; buildId: string; reason: string; actorAccountId: string }) => boolean;
  certifiedEvaluator?: (campaignId: string, identity: { semanticsRevision: string; buildId: string }) => { semanticsRevision: string; buildId: string; backend: string; platform: string; enabled: boolean; certifiedAt: string } | undefined;
};

export interface AccountContributionSummary {
  validatedRanges: number;
  awaitingValidationRanges: number;
  needsReviewRanges: number;
  rejectedRanges: number;
  recentRanges: Array<{ prefix: string; status: "validated" | "checking" | "needs-review" | "not-accepted" }>;
}

export interface ReadyRangeInventory {
  target: number;
  targetVersion: number;
  readyRanges: string;
  reservedScreeningSlots: number;
  deficit: string;
  inventoryStatus: "filling" | "full" | "degraded" | "exhausted" | "below-target";
  generalizedRanges: string;
  generalizedCandidates: string;
  nextCandidateId: string;
  screening: { status: string; lastLatencyMs: number | null; lastScreenedAt: string | null; oldestClaimAgeMs: number | null;
    lastError: string | null; attempts: number; timeouts: number };
}

export interface CampaignOperationalSummary {
  observedAt: string;
  activeLeases: number;
  expiredLeases: number;
  pendingIngestion: number;
  pendingValidation: { queued: number; running: number; total: number; oldestCreatedAt: string | null };
}

export interface LocalApiVariables {
  requestOrigin: URL;
  accountId: string;
}

export type LocalApiEnvironment = {
  Bindings: HttpBindings;
  Variables: LocalApiVariables;
};

export type LocalApiApp = Hono<LocalApiEnvironment>;

export interface AccountCampaignRouteOptions {
  maxRequestBytes: number;
  maxOutstandingUnits: number;
  maxOutstandingCandidates: bigint;
  idFactory: () => string;
  campaigns?: Campaign[];
  accountAuth?: LocalApiOptions["accountAuth"];
  emailAuth?: LocalApiOptions["emailAuth"];
  nativeDeviceAuth?: LocalApiOptions["nativeDeviceAuth"];
}

export type AccountCampaignRouteService = LocalApiService & {
  getReceipt?(submissionId: string): SubmissionReceipt | undefined | Promise<SubmissionReceipt | undefined>;
  hasAcceptedSubmission?(submissionId: string): boolean | Promise<boolean>;
};
