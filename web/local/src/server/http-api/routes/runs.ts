import { assignedPrefix, parseAssignedInterval, parseCanonicalUnitResult } from "../../../../../../shared/domain.ts";
import type { RunStopCondition } from "../../../../../../coordinator/core/contracts.ts";
import Protobuf from "../../../../../../shared/generated/proto/longest_string/v1/runs_pb.js";
import { decodeProtobufRequest, protobufResponse } from "../../../../../../shared/protobuf.ts";
import type { Context } from "hono";
import type { LocalApiApp, LocalApiEnvironment, RunRouteOptions, RunRouteService } from "../types.ts";
import { HttpError, accountForRequest, guestForRequest } from "../http.ts";

const { CreateRunRequest, CreateRunResponse, Run: RunMessage, RunStopCondition: StopMessage,
  ManualStopCondition, CountStopCondition, DurationStopCondition, DeadlineStopCondition,
  ReadRunRequest, ReadRunResponse, OutstandingLease, LeaseCandidateRangesRequest,
  LeaseCandidateRangesResponse, AssignedCandidateRange, LeaseMetadata, EvaluatorIdentity,
  CandidateRangeResult, OutcomeCounts, LengthResult, WinningCandidate, ResultValidation,
  SubmitCandidateRangeRequest, SubmitCandidateRangeResponse, SubmissionReceipt: ReceiptMessage,
  SubmitCandidateRangeBatchRequest, SubmitCandidateRangeBatchResponse, CandidateRangeSubmissionOutcome,
  BatchSubmissionStatus,
  PauseRunRequest, PauseRunResponse, ResumeRunRequest, ResumeRunResponse, StopRunRequest,
  StopRunResponse, ListRunReceiptsRequest, ListRunReceiptsResponse, RunEvidenceSummary,
  ListRunEvidenceRequest, ListRunEvidenceResponse, EvidenceWinner, ListEvidenceWinnersRequest,
  ListEvidenceWinnersResponse, RunState, LeaseOutcome, LeaseWaitingReason } = Protobuf;

export function registerRunRoutes(app: LocalApiApp, service: RunRouteService, options: RunRouteOptions): void {
  const requireRunAccess = async (context: Context<LocalApiEnvironment>, next: () => Promise<void>): Promise<void> => {
    const guestId = await guestForRequest(context.req.raw, service);
    if (!guestId) throw new HttpError(401, "guest session required");
    if (options.accountAuth) {
      const accountId = await accountForRequest(context.req.raw, options);
      if (!accountId) throw new HttpError(401, "account sign-in required");
      if (!await options.accountAuth.accounts.canReadGuestHistory({ kind: "account", accountId }, guestId))
        throw new HttpError(403, "guest session is not linked to the signed-in account");
    }
    context.set("guestId", guestId);
    await next();
  };
  app.use("/api/v1/runs", requireRunAccess);
  app.use("/api/v1/runs/*", requireRunAccess);

  app.post("/api/v1/runs", async context => {
    const guestId = context.get("guestId");
    const body = (await decodeProtobufRequest(context.req.raw, options.maxRequestBytes, CreateRunRequest)).toObject();
    if (!body.campaignId) throw new HttpError(400, "campaignId is required");
    if (options.campaigns && !options.campaigns.some(campaign => campaign.campaignId === body.campaignId))
      throw new HttpError(400, "campaignId is not provisioned by this runtime");
    const stopCondition = body.stopCondition ? parseStopCondition(body.stopCondition) : undefined;
    const run = await service.createRun({
      runId: options.idFactory(), guestId, campaignId: body.campaignId,
      candidateAllowance: body.candidateAllowance || undefined, stopCondition,
    });
    return protobufResponse(new CreateRunResponse().setRun(runMessage(run)), 201);
  });

  app.get("/api/v1/runs/:runId/evidence/:submissionId/winners", async context => {
    const runId = context.req.param("runId"), submissionId = context.req.param("submissionId");
    const run = await service.getRun(runId);
    if (!run || run.guestId !== context.get("guestId")) throw new HttpError(404, "run not found");
    const request = new ListEvidenceWinnersRequest().setRunId(runId).setSubmissionId(submissionId)
      .setLimit(queryNumber(context.req.query("limit")) ?? 0).setCursor(context.req.query("cursor") ?? "");
    const args = request.toObject();
    const page = await service.listEvidenceWinners(runId, submissionId, { limit: args.limit || undefined, cursor: args.cursor || undefined });
    const response = new ListEvidenceWinnersResponse().setItemsList(page.items.map(item =>
      new EvidenceWinner().setCandidateId(item.candidateId).setClaimedScore(item.claimedScore)
        .setReplayState(replayState(item.replayState)).setActualScore(item.actualScore ?? undefined)));
    response.setNextCursor(page.nextCursor ?? "");
    return protobufResponse(response);
  });

  app.get("/api/v1/runs/:runId", async context => {
    const runId = context.req.param("runId"), run = await ownedRun(context, service, runId);
    const request = new ReadRunRequest().setRunId(runId)
      .setStatusLimit(queryNumber(context.req.query("limit")) ?? 0).setStatusCursor(context.req.query("cursor") ?? "")
      .setReceiptLimit(queryNumber(context.req.query("receiptLimit")) ?? 0).setReceiptCursor(context.req.query("receiptCursor") ?? "")
      .setEvidenceLimit(queryNumber(context.req.query("evidenceLimit")) ?? 0).setEvidenceCursor(context.req.query("evidenceCursor") ?? "");
    const q = request.toObject();
    const [status, receipts, evidence, pendingIngestionCount] = await Promise.all([
      service.runStatus(runId, { limit: q.statusLimit || undefined, cursor: q.statusCursor || undefined }),
      service.listRunReceipts(runId, { limit: q.receiptLimit || undefined, cursor: q.receiptCursor || undefined }),
      service.listRunEvidence(runId, { limit: q.evidenceLimit || undefined, cursor: q.evidenceCursor || undefined }),
      service.pendingIngestionCount(runId),
    ]);
    const response = new ReadRunResponse().setRun(runMessage(run))
      .setOutstandingCandidates(status.outstandingCandidates).setOutstandingUnits(status.outstandingUnits)
      .setSubmittedCandidates(status.submittedCandidates).setStatusNextCursor(status.nextCursor ?? "")
      .setReceiptsList(receipts.items.map(receiptMessage)).setReceiptNextCursor(receipts.nextCursor ?? "")
      .setEvidenceList(evidence.items.map(e => new RunEvidenceSummary().setSubmissionId(e.submissionId)
        .setAssurance(e.assurance).setWinnerCount(String(e.winnerCount))))
      .setEvidenceNextCursor(evidence.nextCursor ?? "").setPendingIngestionCount(pendingIngestionCount);
    response.setOutstandingLeasesList(status.outstandingLeases.map(lease => new OutstandingLease()
      .setJobId(lease.jobId).setPrefix((BigInt(lease.interval.startId) >> 36n).toString(16).padStart(7, "0"))
      .setGeneration(lease.generation).setExpiresAtMs(String(Date.parse(lease.expiresAt)))));
    return protobufResponse(response);
  });

  app.post("/api/v1/runs/:runId/results:batch", async context => {
    const runId = context.req.param("runId");
    await ownedRun(context, service, runId);
    // A batch may contain five individually valid requests, each of which is
    // bounded by the ordinary request limit.
    const request = await decodeProtobufRequest(context.req.raw,
      options.maxRequestBytes * MAX_BATCH_SUBMISSIONS, SubmitCandidateRangeBatchRequest);
    const submissions = request.getSubmissionsList();
    if (submissions.length < 1 || submissions.length > MAX_BATCH_SUBMISSIONS)
      throw new HttpError(400, `submissions must contain between 1 and ${MAX_BATCH_SUBMISSIONS} items`);

    const items = submissions.map(message => ({ value: message.toObject(), byteLength: message.serializeBinary().byteLength }));
    const submissionIdCounts = countBy(items, item => item.value.submissionId);
    const rangeCounts = countBy(items, item => {
      const assignment = item.value.assignment;
      if (!assignment?.campaignId || !assignment.prefix) return null;
      return `${assignment.campaignId}:${assignment.prefix}`;
    });
    const outcomes: InstanceType<typeof CandidateRangeSubmissionOutcome>[] = [];
    for (const { value: item, byteLength } of items) {
      const submissionId = item.submissionId ?? "";
      let outcome: InstanceType<typeof CandidateRangeSubmissionOutcome>;
      if (byteLength > options.maxRequestBytes) {
        outcome = batchOutcome(submissionId, BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED, "item_too_large");
      } else if (!submissionId) {
        outcome = batchOutcome("", BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED, "invalid_submission_id");
      } else if ((submissionIdCounts.get(submissionId) ?? 0) > 1) {
        outcome = batchOutcome(submissionId, BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED,
          "duplicate_submission_id_in_batch");
      } else {
        const rangeKey = item.assignment?.campaignId && item.assignment?.prefix
          ? `${item.assignment.campaignId}:${item.assignment.prefix}` : null;
        if (rangeKey && (rangeCounts.get(rangeKey) ?? 0) > 1) {
          outcome = batchOutcome(submissionId, BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED,
            "duplicate_range_in_batch");
        } else {
          outcome = await submitBatchItem(service, runId, item);
        }
      }
      outcomes.push(outcome);
    }
    return protobufResponse(new SubmitCandidateRangeBatchResponse().setOutcomesList(outcomes));
  });

  app.post("/api/v1/runs/:runId/:action", async context => {
    const runId = context.req.param("runId");
    await ownedRun(context, service, runId);
    const action = context.req.param("action");
    if (action === "pause" || action === "resume" || action === "stop") {
      const Req = action === "pause" ? PauseRunRequest : action === "resume" ? ResumeRunRequest : StopRunRequest;
      const req = await decodeProtobufRequest(context.req.raw, options.maxRequestBytes, Req);
      if (req.toObject().runId && req.toObject().runId !== runId) throw new HttpError(400, "runId does not match path");
      const updated = action === "pause" ? await service.pauseRun(runId)
        : action === "resume" ? await service.resumeRun(runId) : await service.stopRun(runId);
      const Res = action === "pause" ? PauseRunResponse : action === "resume" ? ResumeRunResponse : StopRunResponse;
      return protobufResponse(new Res().setRun(runMessage(updated)));
    }
    if (action === "lease") {
      const body = (await decodeProtobufRequest(context.req.raw, options.maxRequestBytes, LeaseCandidateRangesRequest)).toObject();
      if (!Number.isSafeInteger(body.requestedRanges) || body.requestedRanges < 1 || body.requestedRanges > 10)
        throw new HttpError(400, "requestedRanges must be an integer from 1 through 10");
      const outcome = await service.requestCandidateRanges({ runId, requestId: options.idFactory(), requestedRanges: body.requestedRanges,
        maxOutstandingUnits: options.maxOutstandingUnits, maxOutstandingCandidates: options.maxOutstandingCandidates.toString() });
      const response = new LeaseCandidateRangesResponse().setOutcome(leaseOutcome(outcome.status));
      if (outcome.status === "leased") {
        const assignments = outcome.assignments ?? [outcome.assignment];
        response.setAssignmentsList(assignments.map(assignmentMessage));
      } else if (outcome.status === "waiting" && outcome.reason === "reservation-limit") {
        response.setWaitingReason(LeaseWaitingReason.LEASE_WAITING_REASON_RESERVATION_LIMIT);
      }
      return protobufResponse(response);
    }
    if (action === "results") {
      const body = (await decodeProtobufRequest(context.req.raw, options.maxRequestBytes, SubmitCandidateRangeRequest)).toObject();
      if (!body.submissionId) throw new HttpError(400, "submissionId is required");
      const assignment = parseAssignedInterval(assignmentDomain(body.assignment));
      if (assignment.runId !== runId) throw new HttpError(409, "submission does not belong to this run");
      const canonical = parseCanonicalUnitResult(resultDomain(body.result), assignment);
      const { validation: _validation, ...workerResult } = canonical;
      const receipt = await service.submit({ submissionId: body.submissionId, assignment, result: workerResult });
      return protobufResponse(new SubmitCandidateRangeResponse().setReceipt(receiptMessage(receipt)), 202);
    }
    throw new HttpError(404, "route not found");
  });

  app.get("/api/v1/runs/:runId/receipts", async context => {
    const runId = context.req.param("runId"); await ownedRun(context, service, runId);
    const request = new ListRunReceiptsRequest().setRunId(runId).setLimit(queryNumber(context.req.query("limit")) ?? 0)
      .setCursor(context.req.query("cursor") ?? "").toObject();
    const page = await service.listRunReceipts(runId, { limit: request.limit || undefined, cursor: request.cursor || undefined });
    const response = new ListRunReceiptsResponse().setItemsList(page.items.map(receiptMessage)).setNextCursor(page.nextCursor ?? "");
    return protobufResponse(response);
  });
  app.get("/api/v1/runs/:runId/evidence", async context => {
    const runId = context.req.param("runId"); await ownedRun(context, service, runId);
    const request = new ListRunEvidenceRequest().setRunId(runId).setLimit(queryNumber(context.req.query("limit")) ?? 0)
      .setCursor(context.req.query("cursor") ?? "").toObject();
    const page = await service.listRunEvidence(runId, { limit: request.limit || undefined, cursor: request.cursor || undefined });
    const response = new ListRunEvidenceResponse().setItemsList(page.items.map(e => new RunEvidenceSummary()
      .setSubmissionId(e.submissionId).setAssurance(e.assurance)
      .setWinnerCount(String(e.winnerCount)))).setNextCursor(page.nextCursor ?? "");
    return protobufResponse(response);
  });
}

const MAX_BATCH_SUBMISSIONS = 5;

function countBy<T>(items: T[], keyFor: (item: T) => string | null | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const key = keyFor(item);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

async function submitBatchItem(service: RunRouteService, runId: string, item: any): Promise<InstanceType<typeof CandidateRangeSubmissionOutcome>> {
  const submissionId = item.submissionId ?? "";
  try {
    if (!submissionId) return batchOutcome("", BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED, "invalid_submission_id");
    if (!item.assignment || !item.result)
      return batchOutcome(submissionId, BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED, "invalid_submission");
    const assignment = parseAssignedInterval(assignmentDomain(item.assignment));
    if (assignment.runId !== runId)
      return batchOutcome(submissionId, BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED, "job_mismatch");
    const canonical = parseCanonicalUnitResult(resultDomain(item.result), assignment);
    const { validation: _validation, ...workerResult } = canonical;
    const existingResult = service.getReceipt?.(submissionId);
    const existing = existingResult && typeof (existingResult as Promise<unknown>).then === "function"
      ? await existingResult : existingResult;
    const submitResult = service.submit({ submissionId, assignment, result: workerResult });
    const receipt = await submitResult;
    return batchOutcome(submissionId,
      existing ? BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_ALREADY_RECORDED : BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_ACCEPTED,
      "", receiptMessage(receipt));
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError)) throw error;
    return batchOutcome(submissionId, BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED, batchErrorCode(error));
  }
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
  if (message.includes("already has a submission receipt") || message.includes("terminal") || message.includes("does not accept new results")) return "job_terminal";
  if (message.includes("owner") || message.includes("account") || message.includes("caller")) return "not_job_owner";
  if (message.includes("job") && message.includes("mismatch")) return "job_mismatch";
  return "invalid_result";
}

function runMessage(run: any): any {
  const condition = stopConditionMessage(run.stopCondition);
  const state = RunState[`RUN_STATE_${run.state.toUpperCase()}` as keyof typeof RunState] as number;
  const result = new RunMessage().setRunId(run.runId).setGuestId(run.guestId).setCampaignId(run.campaignId)
    .setCandidateAllowance(run.candidateAllowance).setAllocatedCandidates(run.allocatedCandidates).setState(state)
    .setCreatedAtMs(String(Date.parse(run.createdAt))).setStopCondition(condition);
  if (run.expiresAt) result.setExpiresAtMs(String(Date.parse(run.expiresAt)));
  return result;
}
function stopConditionMessage(value: RunStopCondition): any {
  const result = new StopMessage();
  if (value.kind === "manual") return result.setManual(new ManualStopCondition());
  if (value.kind === "count") return result.setCount(new CountStopCondition());
  if (value.kind === "duration") return result.setDuration(new DurationStopCondition().setDurationMs(String(value.durationMs)));
  return result.setDeadline(new DeadlineStopCondition().setDeadlineAtMs(String(Date.parse(value.deadlineAt))));
}
function parseStopCondition(value: any): RunStopCondition {
  if (value.manual) return { kind: "manual" };
  if (value.count) return { kind: "count" };
  if (value.duration) return { kind: "duration", durationMs: Number(value.duration.durationMs) };
  if (value.deadline) return { kind: "deadline", deadlineAt: new Date(Number(value.deadline.deadlineAtMs)).toISOString() };
  throw new HttpError(400, "stopCondition is required");
}
function assignmentMessage(value: any): any {
  const lease = new LeaseMetadata().setGeneration(value.lease.generation).setToken(value.lease.token)
    .setExpiresAtMs(String(Date.parse(value.lease.expiresAt)));
  const evaluator = new EvaluatorIdentity().setSemanticsRevision(value.evaluator.semanticsRevision).setBuildId(value.evaluator.buildId);
  const prefix = value.prefix ?? assignedPrefix(value);
  if (!/^[0-9a-f]{7}$/.test(prefix)) throw new HttpError(400, "assignment is not a seven-nibble candidate prefix");
  return new AssignedCandidateRange().setJobId(value.jobId).setCampaignId(value.campaignId).setRunId(value.runId)
    .setPrefix(prefix).setLease(lease).setEvaluator(evaluator);
}
function assignmentDomain(value: any): any {
  const base = { protocolVersion: 3, kind: "assigned-interval", jobId: value.jobId, campaignId: value.campaignId,
    runId: value.runId, lease: { generation: value.lease.generation, token: value.lease.token,
      expiresAt: new Date(Number(value.lease.expiresAtMs)).toISOString() }, evaluator: value.evaluator };
  return { ...base, prefix: value.prefix };
}
function resultDomain(value: any): any {
  return { protocolVersion: 3, kind: "unit-result", jobId: value.jobId, campaignId: value.campaignId, runId: value.runId,
    leaseGeneration: value.leaseGeneration, evaluator: value.evaluator, outcomes: value.outcomes,
    winnersByLength: Object.fromEntries(value.winnersByLengthList.map((entry: any) => [String(entry.effectiveProgramLength),
      { bestScore: entry.bestScore, winners: entry.winnersList.map((winner: any) => ({ id: winner.id })) }])),
  };
}
function resultMessage(value: any): any {
  const outcomes = new OutcomeCounts().setHalted(value.outcomes.halted).setCycled(value.outcomes.cycled)
    .setPruned(value.outcomes.pruned).setErrors(value.outcomes.errors);
  const winners = Object.entries(value.winnersByLength).map(([length, bucket]: [string, any]) => new LengthResult()
    .setEffectiveProgramLength(Number(length)).setBestScore(bucket.bestScore)
    .setWinnersList(bucket.winners.map((winner: any) => new WinningCandidate().setId(winner.id))));
  return new CandidateRangeResult().setJobId(value.jobId).setCampaignId(value.campaignId).setRunId(value.runId)
    .setLeaseGeneration(value.leaseGeneration).setEvaluator(new EvaluatorIdentity()
      .setSemanticsRevision(value.evaluator.semanticsRevision).setBuildId(value.evaluator.buildId))
    .setOutcomes(outcomes).setWinnersByLengthList(winners);
}
function receiptMessage(value: any): any {
  const result = new ReceiptMessage().setSubmissionId(value.submissionId).setJobId(value.jobId)
    .setState(1).setValidation(1).setReceivedAtMs(String(Date.parse(value.receivedAt)))
    .setResult(resultMessage(value.result))
    .setResultValidation(new ResultValidation().setReport(value.result.validation.report)
      .setWinnerReplay(value.result.validation.winnerReplay).setAssurance(value.result.validation.assurance));
  return result;
}
function leaseOutcome(value: string): number {
  return LeaseOutcome[`LEASE_OUTCOME_${value.toUpperCase()}` as keyof typeof LeaseOutcome] as number;
}
function replayState(value: string): number {
  const states = Protobuf.WinnerReplayState as Record<string, number>;
  return states[`WINNER_REPLAY_STATE_${value.toUpperCase()}`] ?? 0;
}
function queryNumber(value: string | undefined): number | undefined { return value === undefined ? undefined : Number(value); }
async function ownedRun(context: Context<LocalApiEnvironment>, service: RunRouteService, runId: string) {
  const run = await service.getRun(runId);
  if (!run || run.guestId !== context.get("guestId")) throw new HttpError(404, "run not found");
  return run;
}
