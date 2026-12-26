import { ApiError, ConfigurationResponse, runsProtobuf } from "./protobuf-api.js";
import { logApiResponse } from "./app/src/controllers/api-response-log.js";

const FIXED_RANGE_SIZE = 68_719_476_736n;

export function assignmentFromWire(value) {
  if (!value || typeof value !== "object" || typeof value.prefix !== "string") return value;
  if (!/^[0-9a-f]{7}$/.test(value.prefix)) throw new Error("Server returned an invalid seven-nibble candidate prefix.");
  const start = BigInt(`0x${value.prefix}`) << 36n;
  const { prefix: _prefix, ...identity } = value;
  return { ...identity, prefix: (start >> 36n).toString(16).padStart(7, "0"), length: 16,
    interval: { startId: start.toString(), endId: (start + FIXED_RANGE_SIZE).toString() } };
}

export function assignmentToWire(value) {
  if (!value || value.length !== 16) throw new Error("Only seven-nibble candidate ranges are supported by the run API.");
  const start = BigInt(value.interval.startId), end = BigInt(value.interval.endId);
  if (end - start !== FIXED_RANGE_SIZE || start % FIXED_RANGE_SIZE !== 0n)
    throw new Error("Assignment is not one complete seven-nibble prefix range.");
  const { interval: _interval, length: _length, ...identity } = value;
  return { ...identity, prefix: (start >> 36n).toString(16).padStart(7, "0") };
}

function assignmentMessage(value) {
  const P = runsProtobuf;
  const prefix = value.prefix ?? (value.length === 16
    ? (BigInt(value.interval.startId) >> 36n).toString(16).padStart(7, "0") : "");
  if (!/^[0-9a-f]{7}$/.test(prefix)) throw new Error("Only complete seven-nibble candidate ranges can be submitted by this client.");
  return new P.AssignedCandidateRange().setJobId(value.jobId).setCampaignId(value.campaignId)
    .setPrefix(prefix).setLease(new P.LeaseMetadata().setGeneration(value.lease.generation).setToken(value.lease.token)
      .setExpiresAtMs(String(Date.parse(value.lease.expiresAt))))
    .setEvaluator(new P.EvaluatorIdentity().setSemanticsRevision(value.evaluator.semanticsRevision).setBuildId(value.evaluator.buildId));
}

function candidateResultMessage(value) {
  const P = runsProtobuf;
  const outcomes = new P.OutcomeCounts().setHalted(value.outcomes.halted).setCycled(value.outcomes.cycled)
    .setPruned(value.outcomes.pruned).setErrors(value.outcomes.errors);
  const winners = Object.entries(value.winnersByLength).map(([length, bucket]) => new P.LengthResult()
    .setEffectiveProgramLength(Number(length)).setBestScore(bucket.bestScore)
    .setWinnersList(bucket.winners.map(winner => new P.WinningCandidate().setId(winner.id)))
    .setTiedPrograms(bucket.tiedPrograms ?? "0"));
  return new P.CandidateRangeResult().setJobId(value.jobId).setCampaignId(value.campaignId)
    .setLeaseGeneration(value.leaseGeneration)
    .setEvaluator(new P.EvaluatorIdentity().setSemanticsRevision(value.evaluator.semanticsRevision).setBuildId(value.evaluator.buildId))
    .setOutcomes(outcomes).setWinnersByLengthList(winners);
}

function requestMessage(path, body) {
  if (!path.startsWith("/api/v1/campaigns/")) return null;
  const P = runsProtobuf;
  if (path.endsWith("/leases")) return new P.LeaseCandidateRangesRequest()
    .setRequestedRanges(body.requestedRanges).setRequestId(body.requestId);
  if (path.endsWith("/results:batch")) return new P.SubmitCandidateRangeBatchRequest().setSubmissionsList(body.submissions.map(item =>
    new P.SubmitCandidateRangeRequest().setSubmissionId(item.submissionId)
      .setAssignment(assignmentMessage(item.assignment)).setResult(candidateResultMessage(item.result))));
  return null;
}

function assignmentObject(value) {
  const assignment = { ...value, lease: { ...value.lease, expiresAt: new Date(Number(value.lease?.expiresAtMs)).toISOString() } };
  return assignmentFromWire(assignment);
}

function leaseOutcomeName(value) {
  return Object.entries(runsProtobuf.LeaseOutcome).find(([, number]) => number === value)?.[0]
    ?.replace("LEASE_OUTCOME_", "").toLowerCase();
}

function resultObject(value) {
  const winnersByLength = Object.fromEntries(value.winnersByLengthList.map(entry => [String(entry.effectiveProgramLength),
    { bestScore: entry.bestScore, winners: entry.winnersList.map(winner => ({ id: winner.id })),
      ...(BigInt(entry.tiedPrograms || 0) > 0n ? { tiedPrograms: entry.tiedPrograms } : {}) }]));
  return { protocolVersion: 3, kind: "unit-result", jobId: value.jobId, campaignId: value.campaignId,
    leaseGeneration: value.leaseGeneration, evaluator: value.evaluator, outcomes: value.outcomes, winnersByLength };
}

function receiptObject(value) {
  if (!value) return value;
  const state = value.state === runsProtobuf.SubmissionState.SUBMISSION_STATE_RECEIVED ? "received" : "";
  const validation = value.validation === runsProtobuf.SubmissionValidation.SUBMISSION_VALIDATION_PENDING ? "pending" : "";
  return { ...value, state, validation, receivedAt: new Date(Number(value.receivedAtMs)).toISOString(),
    result: resultObject(value.result), resultValidation: value.resultValidation };
}

function decodeCampaignResponse(path, bytes) {
  const P = runsProtobuf;
  const Type = path.endsWith("/leases") ? P.LeaseCandidateRangesResponse
    : path.endsWith("/results:batch") ? P.SubmitCandidateRangeBatchResponse : P.ReadAccountCampaignResponse;
  const value = Type.deserializeBinary(bytes).toObject();
  if (path.endsWith("/leases")) return { status: leaseOutcomeName(value.outcome),
    reason: value.waitingReason === P.LeaseWaitingReason.LEASE_WAITING_REASON_RESERVATION_LIMIT ? "reservation-limit" : undefined,
    assignments: value.assignmentsList.map(assignmentObject) };
  if (path.endsWith("/results:batch")) return { outcomes: value.outcomesList.map(item => ({
    submissionId: item.submissionId, status: Object.entries(P.BatchSubmissionStatus)
      .find(([, number]) => number === item.status)?.[0]?.replace("BATCH_SUBMISSION_STATUS_", "").toLowerCase(),
    errorCode: item.errorCode, receipt: receiptObject(item.receipt),
  })) };
  return { outstandingLeases: value.outstandingLeasesList.map(item => item),
    outstandingCandidates: value.outstandingCandidates, outstandingUnits: value.outstandingUnits,
    submittedCandidates: value.submittedCandidates, receipts: value.receiptsList.map(receiptObject),
    evidence: value.evidenceList, pendingIngestionCount: value.pendingIngestionCount,
    statusNextCursor: value.statusNextCursor, receiptNextCursor: value.receiptNextCursor, evidenceNextCursor: value.evidenceNextCursor };
}

async function protobufHttpError(response, path, method) {
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.toLowerCase();
  if (type !== "application/protobuf") {
    const payload = { error: `Expected application/protobuf, received ${type || "no content type"}` };
    logApiResponse({ method, url: path, status: response.status, ok: false, payload });
    return new Error(`Server returned ${response.status}`);
  }
  const error = ApiError.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
  logApiResponse({ method, url: path, status: response.status, ok: false,
    payload: { code: error.code, message: error.message } });
  const result = new Error(`Server returned ${response.status}: ${error.message || "request failed"}`);
  result.status = response.status;
  result.code = error.code;
  return result;
}

export function createRunApi({ fetchImpl = fetch } = {}) {
  let reservationConfigPromise;
  async function reservationConfig() {
    reservationConfigPromise ??= fetchImpl("/api/v1/config", {
      credentials: "same-origin", cache: "no-store", headers: { Accept: "application/protobuf" },
    }).then(async response => {
      if (!response.ok) throw await protobufHttpError(response, "/api/v1/config", "GET");
      const value = ConfigurationResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
      logApiResponse({ method: "GET", url: "/api/v1/config", status: response.status, ok: true, payload: value });
      return value;
    }).then(value => ({ maxLeaseDurationMs: Number(value.maxLeaseDurationMs),
      maxOutstandingUnits: value.maxOutstandingUnits,
      maxOutstandingCandidates: value.maxOutstandingCandidates }));
    return reservationConfigPromise;
  }
  async function request(path, body, method = "POST", extraHeaders = {}) {
    const message = requestMessage(path, body);
    let response;
    try {
      response = await fetchImpl(path, {
        method, credentials: "same-origin", cache: "no-store",
        headers: { Accept: "application/protobuf", ...(message ? { "Content-Type": "application/protobuf" } : {}), ...extraHeaders },
        ...(message ? { body: message.serializeBinary() } : {}),
      });
    } catch (error) {
      logApiResponse({ method, url: path, status: null, ok: false,
        payload: { error: error instanceof Error ? error.message : String(error) } });
      throw error;
    }
    const value = response.status === 204 ? null : response.ok
      ? decodeCampaignResponse(path, new Uint8Array(await response.arrayBuffer()))
      : await protobufHttpError(response, path, method);
    if (response.ok) {
      const payload = path.endsWith("/results:batch")
        ? { outcomes: value?.outcomes?.map(item => ({ submissionId: item.submissionId, status: item.status,
          errorCode: item.errorCode, receipt: item.receipt ? { submissionId: item.receipt.submissionId,
            jobId: item.receipt.jobId, state: item.receipt.state, validation: item.receipt.validation,
            receivedAt: item.receipt.receivedAt } : undefined })) }
        : path.endsWith("/leases")
          ? { status: value?.status, reason: value?.reason, assignments: value?.assignments?.map(item => ({
            jobId: item.jobId, campaignId: item.campaignId, prefix: item.prefix, lease: item.lease,
          })) }
          : value;
      logApiResponse({ method, url: path, status: response.status, ok: true, payload });
    }
    if (!response.ok) { value.status = response.status; throw value; }
    return value;
  }
  return { request, reservationConfig };
}
