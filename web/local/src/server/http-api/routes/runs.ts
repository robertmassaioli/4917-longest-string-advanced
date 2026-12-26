import { assignedPrefix, parseAssignedInterval, parseCanonicalUnitResult } from "../../../../../../shared/domain.ts";
import Protobuf from "../../../../../../shared/generated/proto/longest_string/v1/runs_pb.js";
import { decodeProtobufRequest, protobufResponse } from "../../../../../../shared/protobuf.ts";
import type { Context } from "hono";
import type { LocalApiApp, LocalApiEnvironment, AccountCampaignRouteOptions, AccountCampaignRouteService } from "../types.ts";
import { HttpError, accountForRequest } from "../http.ts";

const P = Protobuf;
const {
  ReadAccountCampaignRequest, ReadAccountCampaignResponse, OutstandingLease, LeaseCandidateRangesRequest,
  LeaseCandidateRangesResponse, AssignedCandidateRange, LeaseMetadata, EvaluatorIdentity, CandidateRangeResult,
  OutcomeCounts, LengthResult, WinningCandidate, SubmissionReceipt: ReceiptMessage,
  SubmitCandidateRangeBatchRequest, SubmitCandidateRangeBatchResponse, CandidateRangeSubmissionOutcome,
  BatchSubmissionStatus, AccountCampaignEvidenceSummary, ListEvidenceWinnersResponse, EvidenceWinner,
  LeaseOutcome, LeaseWaitingReason, SubmissionState, SubmissionValidation, ResultValidation,
} = P;

export function registerAccountCampaignRoutes(app: LocalApiApp, service: AccountCampaignRouteService, options: AccountCampaignRouteOptions): void {
  const requireAccount = async (context: Context<LocalApiEnvironment>, next: () => Promise<void>): Promise<void> => {
    const accountId = await accountForRequest(context.req.raw, options);
    if (!accountId) throw new HttpError(401, "account sign-in required");
    const isLeaseRequest = context.req.method === "POST" && /^\/api\/v1\/campaigns\/[^/]+\/leases$/.test(context.req.path);
    if (isLeaseRequest && options.accountAuth) {
      const authorization = await options.accountAuth.accounts.authorizationForAccount(accountId);
      if (authorization.candidateAccess === "blocked")
        throw new HttpError(403, "this account is not allowed to receive candidates");
    }
    context.set("accountId", accountId);
    await next();
  };
  app.use("/api/v1/campaigns/:campaignId", requireAccount);
  app.use("/api/v1/campaigns/:campaignId/*", requireAccount);

  app.post("/api/v1/campaigns/:campaignId/leases", async context => {
    const accountId = context.get("accountId"), campaignId = context.req.param("campaignId");
    assertCampaignAvailable(options.campaigns, campaignId);
    const body = (await decodeProtobufRequest(context.req.raw, options.maxRequestBytes, LeaseCandidateRangesRequest)).toObject();
    if (!body.requestId) throw new HttpError(400, "requestId is required");
    if (!Number.isSafeInteger(body.requestedRanges) || body.requestedRanges < 1 || body.requestedRanges > 10)
      throw new HttpError(400, "requestedRanges must be an integer from 1 through 10");
    let evaluator: { semanticsRevision: string; buildId: string } | undefined;
    if (context.req.header("authorization")?.startsWith("Bearer ")) {
      const supported = body.supportedEvaluatorsList ?? [];
      if (!supported.length || supported.length > 16) throw new HttpError(400, "native clients must report 1 to 16 supported evaluator builds");
      for (const candidate of supported) {
        if (!candidate.semanticsRevision || !candidate.buildId) throw new HttpError(400, "supported evaluator identity is incomplete");
        if (service.certifiedEvaluator?.(campaignId, candidate)) { evaluator = candidate; break; }
      }
      if (!evaluator) throw new HttpError(403, "none of this client's evaluator builds are certified for the campaign");
    }
    const outcome = await service.requestCandidateRanges({ accountId, campaignId, requestId: body.requestId,
      requestedRanges: body.requestedRanges, maxOutstandingUnits: options.maxOutstandingUnits,
      maxOutstandingCandidates: options.maxOutstandingCandidates.toString(), evaluator });
    const response = new LeaseCandidateRangesResponse().setOutcome(leaseOutcome(outcome.status));
    if (outcome.status === "leased") response.setAssignmentsList((outcome.assignments ?? [outcome.assignment]).map(assignmentMessage));
    else if (outcome.status === "waiting" && outcome.reason === "reservation-limit")
      response.setWaitingReason(LeaseWaitingReason.LEASE_WAITING_REASON_RESERVATION_LIMIT);
    return protobufResponse(response);
  });

  app.get("/api/v1/campaigns/:campaignId", async context => {
    const accountId = context.get("accountId"), campaignId = context.req.param("campaignId");
    assertCampaignAvailable(options.campaigns, campaignId);
    const request = new ReadAccountCampaignRequest().setStatusLimit(queryNumber(context.req.query("limit")) ?? 0)
      .setStatusCursor(context.req.query("cursor") ?? "").setReceiptLimit(queryNumber(context.req.query("receiptLimit")) ?? 0)
      .setReceiptCursor(context.req.query("receiptCursor") ?? "").setEvidenceLimit(queryNumber(context.req.query("evidenceLimit")) ?? 0)
      .setEvidenceCursor(context.req.query("evidenceCursor") ?? "").toObject();
    const [status, receipts, evidence, pendingIngestionCount] = await Promise.all([
      service.accountCampaignStatus(accountId, campaignId, { limit: request.statusLimit || undefined, cursor: request.statusCursor || undefined }),
      service.listAccountCampaignReceipts(accountId, campaignId, { limit: request.receiptLimit || undefined, cursor: request.receiptCursor || undefined }),
      service.listAccountCampaignEvidence(accountId, campaignId, { limit: request.evidenceLimit || undefined, cursor: request.evidenceCursor || undefined }),
      service.pendingAccountCampaignIngestionCount(accountId, campaignId),
    ]);
    const response = new ReadAccountCampaignResponse().setOutstandingCandidates(status.outstandingCandidates)
      .setOutstandingUnits(status.outstandingUnits).setSubmittedCandidates(status.submittedCandidates)
      .setStatusNextCursor(status.nextCursor ?? "").setReceiptsList(receipts.items.map(receiptMessage))
      .setReceiptNextCursor(receipts.nextCursor ?? "").setEvidenceList(evidence.items.map(e => new AccountCampaignEvidenceSummary()
        .setSubmissionId(e.submissionId).setAssurance(e.assurance).setWinnerCount(String(e.winnerCount))))
      .setEvidenceNextCursor(evidence.nextCursor ?? "").setPendingIngestionCount(pendingIngestionCount);
    response.setOutstandingLeasesList(status.outstandingLeases.map(lease => new OutstandingLease()
      .setJobId(lease.jobId).setPrefix((BigInt(lease.interval.startId) >> 36n).toString(16).padStart(7, "0"))
      .setGeneration(lease.generation).setExpiresAtMs(String(Date.parse(lease.expiresAt)))));
    return protobufResponse(response);
  });

  app.post("/api/v1/campaigns/:campaignId/results:batch", async context => {
    const accountId = context.get("accountId"), campaignId = context.req.param("campaignId");
    assertCampaignAvailable(options.campaigns, campaignId);
    const request = await decodeProtobufRequest(context.req.raw,
      (options.maxRequestBytes + MAX_WINNER_LIST_BYTES) * MAX_BATCH_SUBMISSIONS, SubmitCandidateRangeBatchRequest);
    const submissions = request.getSubmissionsList();
    if (submissions.length < 1 || submissions.length > MAX_BATCH_SUBMISSIONS)
      throw new HttpError(400, `submissions must contain between 1 and ${MAX_BATCH_SUBMISSIONS} items`);
    const outcomes: InstanceType<typeof CandidateRangeSubmissionOutcome>[] = [];
    for (const message of submissions) {
      const item = message.toObject();
      const submissionId = item.submissionId ?? "";
      try {
        if (!submissionId || !item.assignment || !item.result) throw new RangeError("invalid_submission");
        const assignment = assignmentDomain(item.assignment);
        if (assignment.campaignId !== campaignId) throw new RangeError("job_mismatch");
        const result = resultDomain(item.result);
        const canonical = parseCanonicalUnitResult(result, assignment);
        const { validation: _validation, ...workerResult } = canonical;
        const existing = await service.getReceipt?.(submissionId);
        const alreadyAccepted = existing || await service.hasAcceptedSubmission?.(submissionId);
        const receipt = await service.submit({ submissionId, assignment, result: workerResult, accountId });
        outcomes.push(batchOutcome(submissionId, alreadyAccepted || receipt.settled ? BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_ALREADY_RECORDED
          : BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_ACCEPTED, "", receiptMessage(receipt)));
      } catch (error) {
        if (!(error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError)) throw error;
        const code = error instanceof RangeError && error.message in { invalid_submission: 1, job_mismatch: 1 }
          ? error.message : batchErrorCode(error);
        outcomes.push(batchOutcome(submissionId, BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED, code));
      }
    }
    return protobufResponse(new SubmitCandidateRangeBatchResponse().setOutcomesList(outcomes));
  });

  app.get("/api/v1/campaigns/:campaignId/evidence/:submissionId/winners", async context => {
    const accountId = context.get("accountId"), campaignId = context.req.param("campaignId"), submissionId = context.req.param("submissionId");
    const page = await service.listEvidenceWinners(accountId, campaignId, submissionId,
      { limit: queryNumber(context.req.query("limit")), cursor: context.req.query("cursor") ?? undefined });
    const response = new ListEvidenceWinnersResponse().setItemsList(page.items.map(item => new EvidenceWinner()
      .setCandidateId(item.candidateId).setClaimedScore(item.claimedScore).setReplayState(replayState(item.replayState))
      .setActualScore(item.actualScore ?? undefined)));
    return protobufResponse(response.setNextCursor(page.nextCursor ?? ""));
  });
}

const MAX_BATCH_SUBMISSIONS = 5;
/** 1,000 winners at each of the ten lengths from 7 to 16 take about 120 KB. */
const MAX_WINNER_LIST_BYTES = 128 * 1024;
function assertCampaignAvailable(campaigns: AccountCampaignRouteOptions["campaigns"], campaignId: string): void {
  if (!campaignId) throw new HttpError(400, "campaignId is required");
  if (campaigns && !campaigns.some(campaign => campaign.campaignId === campaignId))
    throw new HttpError(400, "campaignId is not provisioned by this runtime");
}
function assignmentMessage(value: any): any {
  const prefix = assignedPrefix(value);
  return new AssignedCandidateRange().setJobId(value.jobId).setCampaignId(value.campaignId).setPrefix(prefix)
    .setLease(new LeaseMetadata().setGeneration(value.lease.generation).setToken(value.lease.token)
      .setExpiresAtMs(String(Date.parse(value.lease.expiresAt))))
    .setEvaluator(new EvaluatorIdentity().setSemanticsRevision(value.evaluator.semanticsRevision).setBuildId(value.evaluator.buildId));
}
function assignmentDomain(value: any): any {
  const generation = value.lease?.generation;
  return parseAssignedInterval({ protocolVersion: 3, kind: "assigned-interval", jobId: value.jobId,
    campaignId: value.campaignId, prefix: value.prefix, lease: { generation, token: value.lease?.token,
      expiresAt: new Date(Number(value.lease?.expiresAtMs)).toISOString() }, evaluator: value.evaluator });
}
function resultDomain(value: any): any {
  const winnersByLength = Object.fromEntries((value.winnersByLengthList ?? []).map((entry: any) =>
    [String(entry.effectiveProgramLength), { bestScore: entry.bestScore, winners: entry.winnersList.map((winner: any) => ({ id: winner.id })),
      ...(BigInt(entry.tiedPrograms || 0) > 0n ? { tiedPrograms: entry.tiedPrograms } : {}) }]));
  return { protocolVersion: 3, kind: "unit-result", jobId: value.jobId, campaignId: value.campaignId,
    leaseGeneration: value.leaseGeneration, evaluator: value.evaluator, outcomes: value.outcomes, winnersByLength };
}
function candidateResultMessage(value: any): any {
  const outcomes = new OutcomeCounts().setHalted(value.outcomes.halted).setCycled(value.outcomes.cycled)
    .setPruned(value.outcomes.pruned).setErrors(value.outcomes.errors);
  const winners = Object.entries(value.winnersByLength).map(([length, bucket]: [string, any]) => new LengthResult()
    .setEffectiveProgramLength(Number(length)).setBestScore(bucket.bestScore)
    .setWinnersList(bucket.winners.map((winner: any) => new WinningCandidate().setId(winner.id)))
    .setTiedPrograms(bucket.tiedPrograms ?? "0"));
  return new CandidateRangeResult().setJobId(value.jobId).setCampaignId(value.campaignId)
    .setLeaseGeneration(value.leaseGeneration).setEvaluator(new EvaluatorIdentity()
      .setSemanticsRevision(value.evaluator.semanticsRevision).setBuildId(value.evaluator.buildId))
    .setOutcomes(outcomes).setWinnersByLengthList(winners);
}
function receiptMessage(value: any): any {
  const result = candidateResultMessage(value.result);
  const validation = new ResultValidation().setReport(value.result.validation.report)
    .setWinnerReplay(value.result.validation.winnerReplay).setAssurance(value.result.validation.assurance);
  return new ReceiptMessage().setSubmissionId(value.submissionId).setJobId(value.jobId)
    .setState(SubmissionState.SUBMISSION_STATE_RECEIVED).setValidation(SubmissionValidation.SUBMISSION_VALIDATION_PENDING)
    .setReceivedAtMs(String(Date.parse(value.receivedAt))).setResult(result).setResultValidation(validation);
}
function batchOutcome(submissionId: string, status: number, errorCode: string, receipt?: any): InstanceType<typeof CandidateRangeSubmissionOutcome> {
  const outcome = new CandidateRangeSubmissionOutcome().setSubmissionId(submissionId).setStatus(status).setErrorCode(errorCode);
  if (receipt) outcome.setReceipt(receipt);
  return outcome;
}
function batchErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (message.includes("submission id") && (message.includes("different") || message.includes("conflict"))) return "submission_id_conflict";
  if (message.includes("stale") || message.includes("generation")) return "stale_lease_generation";
  if (message.includes("expired")) return "lease_expired";
  if (message.includes("already has a submission receipt") || message.includes("terminal")) return "job_terminal";
  if (message.includes("owner") || message.includes("account") || message.includes("caller")) return "not_job_owner";
  return "invalid_result";
}
function leaseOutcome(value: string): number {
  return value === "leased" ? LeaseOutcome.LEASE_OUTCOME_LEASED : value === "exhausted"
    ? LeaseOutcome.LEASE_OUTCOME_EXHAUSTED : LeaseOutcome.LEASE_OUTCOME_WAITING;
}
function replayState(value: string): number { return ({ queued: 1, running: 2, replayed: 3, rejected: 4 } as Record<string, number>)[value] ?? 0; }
function queryNumber(value: string | undefined): number | undefined { return value === undefined ? undefined : Number(value); }
