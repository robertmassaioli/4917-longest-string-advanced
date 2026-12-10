import type { CandidateRangeValidationPort } from "./candidate-range-validation-port.ts";
import type {
  AccountCampaignEvidencePage,
  AccountCampaignListOptions,
  AccountCampaignReceiptPage,
  AccountCampaignStatus,
  AccountCampaignStatusOptions,
  EvidenceWinnerPage,
  LeaseOutcome,
  LeaseRequest,
  RequestCandidateRangesInput,
  SubmissionReceipt,
  SubmitUnitResultInput,
} from "./contracts.ts";
import type { Awaitable } from "./contracts.ts";

/**
 * Framework-independent application boundary for the candidate-range workflow.
 * HTTP, command-line tools, and tests call these use cases without depending
 * on Hono, a Node HTTP server, or SQLite implementation details.
 */
export interface ApplicationPort extends CandidateRangeValidationPort {
  accountCampaignStatus(accountId: string, campaignId: string, options?: AccountCampaignStatusOptions): Awaitable<AccountCampaignStatus>;
  leaseOutcome(input: LeaseRequest): Awaitable<LeaseOutcome>;
  requestCandidateRanges(input: RequestCandidateRangesInput): Awaitable<LeaseOutcome>;
  submit(input: SubmitUnitResultInput): Awaitable<SubmissionReceipt>;
  listAccountCampaignReceipts(accountId: string, campaignId: string, options?: AccountCampaignListOptions): Awaitable<AccountCampaignReceiptPage>;
  listAccountCampaignEvidence(accountId: string, campaignId: string, options?: AccountCampaignListOptions): Awaitable<AccountCampaignEvidencePage>;
  listEvidenceWinners(accountId: string, campaignId: string, submissionId: string, options?: AccountCampaignListOptions): Awaitable<EvidenceWinnerPage>;
  pendingAccountCampaignIngestionCount(accountId: string, campaignId: string): Awaitable<number>;
}
