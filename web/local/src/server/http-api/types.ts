import type { HttpBindings } from "@hono/node-server";
import type { Hono } from "hono";
import type { ApplicationPort, Campaign } from "../../../../../coordinator/core/contracts.ts";
import type { AccountService } from "../../../../../shared/account.ts";
import type { AccountLoginService } from "../../../../../shared/account-login.ts";
import type { ContributionService } from "../../../../../shared/contribution.ts";
import type { SqliteWinnerReadStore } from "../../stores/winner-read-store.ts";

export interface LocalApiOptions {
  maxRequestBytes?: number;
  maxCandidatesPerUnit?: string;
  maxOutstandingUnitsPerRun?: number;
  maxOutstandingCandidatesPerRun?: string;
  leaseDurationMs?: number;
  leaseRenewalIntervalMs?: number;
  idFactory?: () => string;
  tokenFactory?: () => string;
  staticDirectory?: string;
  /** Exact HTTPS origin exposed by a trusted local tunnel such as ngrok. */
  publicOrigin?: string;
  campaigns?: Campaign[];
  accountAuth?: { accounts: AccountService; loginForOrigin(origin: string): AccountLoginService };
  emailAuth?: {
    handler(request: Request): Promise<Response>;
    accountForRequest(headers: Headers): Promise<string | undefined>;
    profileForRequest?(headers: Headers): Promise<{ name: string; email: string } | undefined>;
    devMagicLinksEnabled?: boolean;
    requestDevelopmentMagicLink?(email: string, callbackURL: string, headers: Headers): Promise<string>;
  };
  contributions?: Pick<ContributionService, "readSnapshot" | "readSnapshotMembership" | "readSnapshotWithMembership">;
  winnerReads?: Pick<SqliteWinnerReadStore, "readPublic" | "readAccount">;
}

export type LocalApiService = ApplicationPort & {
  listCampaigns?: () => Campaign[] | Promise<Campaign[]>;
  campaignOperationalSummary?: (campaignId: string) => CampaignOperationalSummary | Promise<CampaignOperationalSummary>;
  campaignDispatchState?: (campaignId: string) => { paused: boolean; reason: string | null; changedAt: string | null; changedBy: string | null } | undefined;
  setCampaignDispatch?: (input: { campaignId: string; paused: boolean; reason: string; actorAccountId: string }) => unknown;
};

export interface CampaignOperationalSummary {
  observedAt: string;
  activeLeases: number;
  expiredLeases: number;
  pendingIngestion: number;
  pendingValidation: { queued: number; running: number; total: number; oldestCreatedAt: string | null };
}

export interface LocalApiVariables {
  requestOrigin: URL;
  guestId: string;
}

export type LocalApiEnvironment = {
  Bindings: HttpBindings;
  Variables: LocalApiVariables;
};

export type LocalApiApp = Hono<LocalApiEnvironment>;

export interface RunRouteOptions {
  maxRequestBytes: number;
  maxUnitSize: bigint;
  maxOutstandingUnits: number;
  maxOutstandingCandidates: bigint;
  leaseDurationMs: number;
  idFactory: () => string;
  campaigns?: Campaign[];
  accountAuth?: LocalApiOptions["accountAuth"];
  emailAuth?: LocalApiOptions["emailAuth"];
}

export type RunRouteService = LocalApiService;
