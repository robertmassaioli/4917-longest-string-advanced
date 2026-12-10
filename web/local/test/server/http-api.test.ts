import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CANDIDATE_RANGE_SIZE, canonicalUnitResultBytes, effectiveProgramLength, type AssignedInterval, type AssignedPrefix } from "../../../../shared/domain.ts";
import { AccountService } from "../../../../shared/account.ts";
import { AccountLoginService, accountSessionTokenHash } from "../../../../shared/account-login.ts";
import type { ContributionSnapshot } from "../../../../shared/contribution.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";
import { SqliteAccountStore } from "../../src/auth/account-store.ts";
import { createLocalApiServer, listenLocalApi } from "../../src/server/http-api.ts";
import Protobuf from "../../../../shared/generated/proto/longest_string/v1/transport_pb.js";
import RunsProtobuf from "../../../../shared/generated/proto/longest_string/v1/runs_pb.js";
import { canonicalUnitResultBytes as browserCanonicalBytes } from "../../../browser/canonical-result.js";

interface Harness {
  now: { value: number };
  makeService(): LocalDomainService;
  makeApi(service: LocalDomainService, options?: { maxRequestBytes?: number; maxOutstandingUnitsPerRun?: number;
    maxOutstandingCandidatesPerRun?: string;
    staticDirectory?: string;
    contributions?: { readSnapshot(limit?: number): Promise<ContributionSnapshot | undefined> | ContributionSnapshot | undefined;
      readSnapshotMembership?(limit?: number): Array<{accountId:string;rank:number}> | undefined };
    winnerReads?: { readPublic(memberships:Array<{accountId:string;rank:number}>,limit?:number):unknown[]; readAccount(accountId:string,limit?:number):unknown[] };
    accountAuth?: any }): Promise<{ baseUrl: string; close(): Promise<void> }>;
}

async function harness(context: TestContext): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-http-"));
  const databasePath = join(directory, "campaign.sqlite");
  const now = { value: 1_800_000_000_000 };
  const services: LocalDomainService[] = [];
  const servers: Array<ReturnType<typeof createLocalApiServer>> = [];
  let id = 0;
  let session = 0;
  const makeService = () => {
    const service = new LocalDomainService(databasePath, { clock: () => now.value, idFactory: () => `api-id-${++id}` });
    services.push(service);
    return service;
  };
  const makeApi = async (service: LocalDomainService, options: { maxRequestBytes?: number; maxOutstandingUnitsPerRun?: number;
    maxOutstandingCandidatesPerRun?: string;
    staticDirectory?: string;
    contributions?: { readSnapshot(limit?: number): Promise<ContributionSnapshot | undefined> | ContributionSnapshot | undefined;
      readSnapshotMembership?(limit?: number): Array<{accountId:string;rank:number}> | undefined };
    winnerReads?: { readPublic(memberships:Array<{accountId:string;rank:number}>,limit?:number):unknown[]; readAccount(accountId:string,limit?:number):unknown[] };
    accountAuth?: any } = {}) => {
    const server = createLocalApiServer(service, {
      ...options,
      idFactory: () => `api-id-${++id}`,
      tokenFactory: () => `opaque_guest_token_${++session}_abcdefghijklmnopqrstuvwx`,
    });
    servers.push(server);
    const address = await listenLocalApi(server);
    return {
      baseUrl: `http://127.0.0.1:${address.port}`,
      close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
    };
  };
  context.after(async () => {
    for (const server of servers) {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
    for (const service of services) {
      try { service.close(); } catch { /* already closed while reopening the database */ }
    }
    await rm(directory, { recursive: true, force: true });
  });
  return { now, makeService, makeApi };
}

function installCampaign(service: LocalDomainService, length = 16): void {
  service.createCampaign({
    campaignId: "campaign-1",
    length,
    evaluator: { semanticsRevision: "machine-1", buildId: "build-1" },
  });
}

test("client-side route URLs serve the app shell while unknown paths remain unavailable", async context => {
  const h = await harness(context), service = h.makeService();
  const staticDirectory = await mkdtemp(join(tmpdir(), "proposal18-spa-"));
  context.after(() => rm(staticDirectory, { recursive: true, force: true }));
  await writeFile(join(staticDirectory, "index.html"), "<main>4917 app shell</main>");
  await writeFile(join(staticDirectory, "cpu-worker-pool.js"), "export const pool = true;");
  const api = await h.makeApi(service, { staticDirectory });

  for (const route of ["/account", "/account/", "/login", "/leaderboard", "/run-configuration"]) {
    const response = await fetch(`${api.baseUrl}${route}`);
    assert.equal(response.status, 200, `${route} should load the client-side app shell`);
    assert.match(await response.text(), /4917 app shell/);
  }
  const workerPool = await fetch(`${api.baseUrl}/cpu-worker-pool.js`);
  assert.equal(workerPool.status, 200);
  assert.match(await workerPool.text(), /pool = true/);
  assert.equal((await fetch(`${api.baseUrl}/not-a-client-route`)).status, 404);
});

test("versioned campaign listing uses the generated Protobuf contract", async context => {
  const h = await harness(context), service = h.makeService();
  installCampaign(service, 6);
  const api = await h.makeApi(service);
  const response = await fetch(`${api.baseUrl}/api/v1/campaigns`, { headers: { Accept: "application/protobuf" } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/protobuf");
  const body = Protobuf.CampaignListResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
  assert.deepEqual(body.itemsList, [{ campaignId: "campaign-1", length: 6,
    evaluator: { semanticsRevision: "machine-1", buildId: "build-1" } }]);
  const noAccept = await fetch(`${api.baseUrl}/api/v1/campaigns`);
  assert.equal(noAccept.status, 406);
  assert.equal(noAccept.headers.get("content-type"), "application/protobuf");
  const error = Protobuf.ApiError.deserializeBinary(new Uint8Array(await noAccept.arrayBuffer())).toObject();
  assert.equal(error.code, "unsupported_media_type");
});

test("public contribution route returns a cookie-free not-ready snapshot and bounds its limit", async context => {
  const h = await harness(context), service = h.makeService();
  const limits: number[] = [];
  const api = await h.makeApi(service, { contributions: { readSnapshot: limit => { limits.push(limit ?? 100); return undefined; } } });
  const response = await fetch(`${api.baseUrl}/api/v1/leaderboard/contributions?limit=900`, { headers: { Accept: "application/protobuf" } });
  assert.equal(response.status, 200);
  assert.deepEqual(await protobufObject(response, Protobuf.ContributionLeaderboardResponse), { refreshedAtMs: "0", rowsList: [] });
  assert.deepEqual(limits, [500]);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal((await fetch(`${api.baseUrl}/api/v1/leaderboard/contributions?limit=0`, { headers: { Accept: "application/protobuf" } })).status, 400);
  const failingApi = await h.makeApi(service, { contributions: { readSnapshot: () => { throw new Error("storage unavailable"); } } });
  assert.equal((await fetch(`${failingApi.baseUrl}/api/v1/leaderboard/contributions`, { headers: { Accept: "application/protobuf" } })).status, 503);
});

test("winner routes bound responses, keep identities private and require account authentication", async context => {
  const h = await harness(context), service = h.makeService();
  const publicFields: Array<{accountId:string;rank:number}> = [];
  const publicRows = Array.from({length:25}, (_,i) => ({ alias:`alias-${i}`, contributionRank:i+1, programLength:1, program:"0",
    candidateId:"0", outputLength:"1", semanticsRevision:"machine-1", candidateRange:{startId:"0",endId:"1"} }));
  const personal = [{ programLength:1, program:"0", candidateId:"0", outputLength:"1", semanticsRevision:"machine-1", candidateRange:{startId:"0",endId:"1"} }];
  const api = await h.makeApi(service, {
    contributions: { readSnapshot: () => ({refreshedAtMs:123,rows:[]}), readSnapshotMembership: () => [{accountId:"private-account",rank:1}] },
    winnerReads: { readPublic: (memberships,limit) => { publicFields.push(...memberships); return publicRows.slice(0,limit); }, readAccount: (_accountId,limit) => personal.slice(0,limit) },
    accountAuth: { accounts: { accountForSession: async (hash:string) => hash === accountSessionTokenHash("personal-token") ? "private-account" : undefined } },
  });
  const publicResponse = await fetch(`${api.baseUrl}/api/v1/leaderboard/winners?limit=900`, { headers: { Accept: "application/protobuf" } });
  assert.equal(publicResponse.status,200);
  const publicMessage = await protobufObject(publicResponse, Protobuf.WinnerLeaderboardResponse);
  assert.equal(publicMessage.refreshedAtMs,"123");
  assert.equal(publicMessage.rowsList.length,20);
  assert.equal(JSON.stringify(publicMessage).includes("private-account"),false);
  assert.deepEqual(publicFields,[{accountId:"private-account",rank:1}]);
  assert.equal((await fetch(`${api.baseUrl}/api/v1/leaderboard/winners?limit=0`, { headers: { Accept: "application/protobuf" } })).status,400);
  assert.equal((await fetch(`${api.baseUrl}/api/v1/account/winners`, {headers:{Accept:"application/protobuf"}})).status,401);
  const personalResponse = await fetch(`${api.baseUrl}/api/v1/account/winners`, {headers:{Accept:"application/protobuf",Cookie:"p18_account=personal-token"}});
  assert.equal(personalResponse.status,200);
  const personalMessage = await protobufMessage(personalResponse, Protobuf.PersonalWinnersResponse);
  assert.equal(personalMessage.getRowsList().length, 1);
  assert.equal(personalMessage.getRowsList()[0]!.hasAlias(), false);
  assert.equal(personalMessage.getRowsList()[0]!.hasContributionRank(), false);
  assert.equal(personalMessage.getRowsList()[0]!.getAliasSelected(), false);
});

test("evidence summary avoids winners and nested route pages a large tie set", async context => {
  const h = await harness(context), service = h.makeService();
  installCampaign(service, 16);
  const api = await h.makeApi(service), guest = await newGuest(api.baseUrl);
  const rangeSize = CANDIDATE_RANGE_SIZE;
  const created = await post(api.baseUrl, "/api/v1/runs", { campaignId: "campaign-1", candidateAllowance: rangeSize.toString() }, guest.cookie);
  const { run } = await protobufObject(created, RunsProtobuf.CreateRunResponse);
  const leased = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "large-tie");
  assert.equal(leased.status, 200, await leased.clone().text());
  const { assignmentsList } = await protobufObject(leased, RunsProtobuf.LeaseCandidateRangesResponse);
  const assignment = assignmentsList[0] && expandProtobufAssignment(assignmentsList[0]);
  assert.ok(assignment);
  const winnersByLength: Record<string, { bestScore: string; winners: Array<{ id: string }> }> = {};
  for (let index = 0; index < 105; index++) {
    const id = (BigInt(assignment.interval.startId) + BigInt(index)).toString();
    const key = String(effectiveProgramLength(BigInt(id), assignment.length));
    const bucket = winnersByLength[key] ??= { bestScore: "1", winners: [] };
    bucket.winners.push({ id });
  }
  const result = { protocolVersion: 3, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
    runId: assignment.runId, leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator, outcomes: { halted: "105", cycled: (rangeSize - 105n).toString(), pruned: "0", errors: "0" },
    winnersByLength };
  const { validation: _validation, ...workerResult } = result;
  service.submit({ submissionId: "large-tie-report", assignment, result: workerResult });
  service.ingestOne("large-tie-report");

  const evidenceResponse = await fetch(`${api.baseUrl}/api/v1/runs/${run.runId}?evidenceLimit=1`, { headers: { Cookie: guest.cookie, Accept: "application/protobuf" } });
  const evidence = await protobufObject(evidenceResponse, RunsProtobuf.ReadRunResponse);
  assert.deepEqual(evidence.evidenceList, [{ submissionId: "large-tie-report", assurance: "unselected", winnerCount: "105" }]);
  const firstResponse = await fetch(`${api.baseUrl}/api/v1/runs/${run.runId}/evidence/large-tie-report/winners?limit=100`,
    { headers: { Cookie: guest.cookie, Accept: "application/protobuf" } });
  const first = await protobufObject(firstResponse, RunsProtobuf.ListEvidenceWinnersResponse);
  assert.equal(first.itemsList.length, 100);
  assert.ok(first.nextCursor);
  const secondResponse = await fetch(`${api.baseUrl}/api/v1/runs/${run.runId}/evidence/large-tie-report/winners?limit=100&cursor=${encodeURIComponent(first.nextCursor!)}`,
    { headers: { Cookie: guest.cookie, Accept: "application/protobuf" } });
  const second = await protobufObject(secondResponse, RunsProtobuf.ListEvidenceWinnersResponse);
  assert.deepEqual(second.itemsList.map(row => row.candidateId), Array.from({ length: 5 }, (_, index) =>
    (BigInt(assignment.interval.startId) + 100n + BigInt(index)).toString()));
  assert.equal(second.nextCursor, "");
});

async function post(baseUrl: string, path: string, body: unknown, cookie?: string, origin?: string, idempotencyKey?: string): Promise<Response> {
  const wirePath = path.replace(/^\/api\/runs(?=\/|$)/, "/api/v1/runs");
  const encoded = encodeApiRequest(wirePath, body);
  void idempotencyKey; // Idempotency is generated server-side; it is not a client wire field.
  return fetch(`${baseUrl}${wirePath}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/protobuf", Accept: "application/protobuf",
      ...(cookie ? { Cookie: cookie } : {}),
      Origin: origin ?? baseUrl,
    },
    body: encoded,
  });
}

function encodeApiRequest(path: string, raw: any): Uint8Array {
  const R = RunsProtobuf;
  if (path === "/api/v1/runs") {
    const request = new R.CreateRunRequest().setCampaignId(raw.campaignId);
    if (raw.candidateAllowance !== undefined) request.setCandidateAllowance(String(raw.candidateAllowance));
    if (raw.stopCondition?.kind === "deadline") request.setStopCondition(new R.RunStopCondition().setDeadline(
      new R.DeadlineStopCondition().setDeadlineAtMs(String(Date.parse(raw.stopCondition.deadlineAt)))));
    return request.serializeBinary();
  }
  if (path.endsWith("/lease")) return new R.LeaseCandidateRangesRequest().setRequestedRanges(raw.requestedRanges).serializeBinary();
  if (path.endsWith("/results:batch")) return new R.SubmitCandidateRangeBatchRequest()
    .setSubmissionsList(raw.submissions.map((item: any) => candidateSubmissionMessage(item))).serializeBinary();
  if (path.endsWith("/pause")) return new R.PauseRunRequest().serializeBinary();
  if (path.endsWith("/resume")) return new R.ResumeRunRequest().serializeBinary();
  if (path.endsWith("/stop")) return new R.StopRunRequest().serializeBinary();
  if (path === "/api/v1/account/logout") return new Uint8Array();
  throw new Error(`No Protobuf request mapping for ${path}`);
}

function candidateSubmissionMessage(raw: any) {
  const R = RunsProtobuf;
  const assignment = raw.assignment;
  const wireAssignment = new R.AssignedCandidateRange().setJobId(assignment.jobId).setCampaignId(assignment.campaignId)
    .setRunId(assignment.runId).setPrefix(assignment.prefix ?? (BigInt(assignment.interval.startId) >> 36n).toString(16).padStart(7, "0"))
    .setLease(new R.LeaseMetadata().setGeneration(String(assignment.lease.generation)).setToken(assignment.lease.token)
      .setExpiresAtMs(String(Date.parse(assignment.lease.expiresAt))))
    .setEvaluator(new R.EvaluatorIdentity().setSemanticsRevision(assignment.evaluator.semanticsRevision).setBuildId(assignment.evaluator.buildId));
  const result = raw.result;
  const wireResult = new R.CandidateRangeResult().setJobId(result.jobId).setCampaignId(result.campaignId).setRunId(result.runId)
    .setLeaseGeneration(String(result.leaseGeneration))
    .setEvaluator(new R.EvaluatorIdentity().setSemanticsRevision(result.evaluator.semanticsRevision).setBuildId(result.evaluator.buildId))
    .setOutcomes(new R.OutcomeCounts().setHalted(result.outcomes.halted).setCycled(result.outcomes.cycled)
      .setPruned(result.outcomes.pruned).setErrors(result.outcomes.errors));
  wireResult.setWinnersByLengthList(Object.entries(result.winnersByLength).map(([length, bucket]: [string, any]) =>
    new R.LengthResult().setEffectiveProgramLength(Number(length)).setBestScore(bucket.bestScore)
      .setWinnersList(bucket.winners.map((winner: any) => new R.WinningCandidate().setId(winner.id)))));
  return new R.SubmitCandidateRangeRequest().setSubmissionId(raw.submissionId).setAssignment(wireAssignment).setResult(wireResult);
}

async function protobufMessage<T extends { toObject(): any }>(response: Response, Message: { deserializeBinary(bytes: Uint8Array): T }): Promise<T> {
  return Message.deserializeBinary(new Uint8Array(await response.arrayBuffer()));
}
async function protobufObject<T extends { toObject(): any }>(response: Response, Message: { deserializeBinary(bytes: Uint8Array): T }): Promise<ReturnType<T["toObject"]>> {
  return (await protobufMessage(response, Message)).toObject();
}

async function postProtobuf(baseUrl: string, path: string, body: Uint8Array, options: { cookie?: string; origin?: string } = {}) {
  return fetch(`${baseUrl}${path}`, { method: "POST", headers: {
    Accept: "application/protobuf", "Content-Type": "application/protobuf",
    ...(options.cookie ? { Cookie: options.cookie } : {}), Origin: options.origin ?? baseUrl,
  }, body });
}

async function newGuest(baseUrl: string): Promise<{ cookie: string; token: string }> {
  const response = await postProtobuf(baseUrl, "/api/v1/guest-session", new Protobuf.GuestSessionRequest().serializeBinary());
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal(response.headers.get("content-type"), "application/protobuf");
  const guest = Protobuf.GuestSessionResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
  assert.ok(Number(guest.createdAtMs) > 0);
  const setCookie = response.headers.get("set-cookie");
  assert.ok(setCookie);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  const cookie = setCookie.split(";", 1)[0]!;
  return { cookie, token: cookie.slice("p18_guest=".length) };
}

function cycleReport(assignment: AssignedInterval) {
  const width = BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId);
  return {
    protocolVersion: 3,
    kind: "unit-result",
    jobId: assignment.jobId,
    campaignId: assignment.campaignId,
    runId: assignment.runId,
    leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator,
    outcomes: { halted: "0", cycled: width.toString(), pruned: "0", errors: "0" },
    winnersByLength: {},
  };
}

function expandAssignment(wire: AssignedInterval | AssignedPrefix): AssignedInterval {
  if ("interval" in wire) return wire;
  const startId = BigInt(`0x${wire.prefix}`) * CANDIDATE_RANGE_SIZE;
  const { prefix: _prefix, ...identity } = wire;
  const lease = "expiresAtMs" in wire.lease
    ? { generation: wire.lease.generation, token: wire.lease.token, expiresAt: new Date(Number(wire.lease.expiresAtMs)).toISOString() }
    : wire.lease;
  return { ...identity, lease, kind: "assigned-interval", length: 16,
    interval: { startId: startId.toString(), endId: (startId + CANDIDATE_RANGE_SIZE).toString() } };
}

function expandProtobufAssignment(wire: any): AssignedInterval {
  const startId = BigInt(`0x${wire.prefix}`) * CANDIDATE_RANGE_SIZE;
  return { protocolVersion: 3, kind: "assigned-interval", jobId: wire.jobId, campaignId: wire.campaignId, runId: wire.runId,
    lease: { generation: wire.lease.generation, token: wire.lease.token, expiresAt: new Date(Number(wire.lease.expiresAtMs)).toISOString() },
    evaluator: wire.evaluator, length: 16,
    interval: { startId: startId.toString(), endId: (startId + CANDIDATE_RANGE_SIZE).toString() } };
}

test("guest can create an inert run, receive a clamped lease, submit, and read pending status", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service);
  const guest = await newGuest(api.baseUrl);
  const created = await post(api.baseUrl, "/api/v1/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() }, guest.cookie);
  assert.equal(created.status, 201);
  const { run } = await protobufObject(created, RunsProtobuf.CreateRunResponse);
  assert.equal(run.state, RunsProtobuf.RunState.RUN_STATE_CREATED);
  assert.equal(run.allocatedCandidates, "0");

  const leaseResponse = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, {
    requestedRanges: 1,
  }, guest.cookie, undefined, "lease-stable-1");
  assert.equal(leaseResponse.status, 200, await leaseResponse.clone().text());
  assert.equal(leaseResponse.status, 200);
  const { assignmentsList } = await protobufObject(leaseResponse, RunsProtobuf.LeaseCandidateRangesResponse);
  const assignment = assignmentsList[0] && expandProtobufAssignment(assignmentsList[0]);
  assert.ok(assignment);
  assert.equal(BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId), CANDIDATE_RANGE_SIZE);
  assert.equal(Date.parse(assignment.lease.expiresAt) - h.now.value, 86_400_000);
  const result = cycleReport(assignment);
  const submitted = await post(api.baseUrl, `/api/runs/${run.runId}/results:batch`, {
    submissions: [{ submissionId: "http-submission-1", assignment, result }],
  }, guest.cookie);
  assert.equal(submitted.status, 200);
  const { outcomesList } = await protobufObject(submitted, RunsProtobuf.SubmitCandidateRangeBatchResponse);
  const receipt = outcomesList[0]!.receipt!;
  assert.equal(receipt.state, RunsProtobuf.SubmissionState.SUBMISSION_STATE_RECEIVED);
  assert.equal(receipt.validation, RunsProtobuf.SubmissionValidation.SUBMISSION_VALIDATION_PENDING);
  assert.equal(service.pendingOutbox().length, 1);
  assert.match(submitted.headers.get("cache-control") ?? "", /no-store/);
  const legacySingleRoute = await postProtobuf(api.baseUrl, `/api/v1/runs/${run.runId}/results`,
    new RunsProtobuf.SubmitCandidateRangeRequest().serializeBinary(), { cookie: guest.cookie });
  assert.equal(legacySingleRoute.status, 404, "only the batch result endpoint is available");

  const statusResponse = await fetch(`${api.baseUrl}/api/v1/runs/${run.runId}`, { headers: { Cookie: guest.cookie, Accept: "application/protobuf" } });
  assert.equal(statusResponse.status, 200);
  const status = await protobufObject(statusResponse, RunsProtobuf.ReadRunResponse);
  assert.equal(status.run.state, RunsProtobuf.RunState.RUN_STATE_COMPLETED);
  assert.deepEqual(status.receiptsList.map(item => [item.submissionId, item.validation]), [["http-submission-1", RunsProtobuf.SubmissionValidation.SUBMISSION_VALIDATION_PENDING]]);
});

test("batch submission records valid results independently and reports idempotent retries", async context => {
  const h = await harness(context), service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service), guest = await newGuest(api.baseUrl);
  const created = await post(api.baseUrl, "/api/v1/runs", { campaignId: "campaign-1",
    candidateAllowance: (CANDIDATE_RANGE_SIZE * 2n).toString() }, guest.cookie);
  const { run } = await protobufObject(created, RunsProtobuf.CreateRunResponse);
  const leaseResponse = await post(api.baseUrl, `/api/v1/runs/${run.runId}/lease`, { requestedRanges: 2 }, guest.cookie);
  const { assignmentsList } = await protobufObject(leaseResponse, RunsProtobuf.LeaseCandidateRangesResponse);
  assert.equal(assignmentsList.length, 2);
  const assignments = assignmentsList.map(expandProtobufAssignment);
  const submissions = assignments.map((assignment, index) => ({ submissionId: `batch-${index}`,
    assignment, result: cycleReport(assignment) }));
  submissions[1].result.outcomes.errors = "1";

  const response = await post(api.baseUrl, `/api/v1/runs/${run.runId}/results:batch`, { submissions }, guest.cookie);
  assert.equal(response.status, 200, await response.clone().text());
  const decoded = await protobufObject(response, RunsProtobuf.SubmitCandidateRangeBatchResponse);
  assert.deepEqual(decoded.outcomesList.map(item => [item.submissionId, item.status, item.errorCode]), [
    ["batch-0", RunsProtobuf.BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_ACCEPTED, ""],
    ["batch-1", RunsProtobuf.BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED, "invalid_result"],
  ]);
  assert.equal(service.getReceipt("batch-0")?.validation, "pending");
  assert.equal(service.getReceipt("batch-1"), undefined);

  const retry = await post(api.baseUrl, `/api/v1/runs/${run.runId}/results:batch`, { submissions }, guest.cookie);
  assert.equal(retry.status, 200);
  const retried = await protobufObject(retry, RunsProtobuf.SubmitCandidateRangeBatchResponse);
  assert.equal(retried.outcomesList[0].status, RunsProtobuf.BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_ALREADY_RECORDED);
  assert.equal(retried.outcomesList[1].status, RunsProtobuf.BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED);
});

test("batch submission rejects an envelope with more than five results before writing", async context => {
  const h = await harness(context), service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service), guest = await newGuest(api.baseUrl);
  const created = await post(api.baseUrl, "/api/v1/runs", { campaignId: "campaign-1" }, guest.cookie);
  const { run } = await protobufObject(created, RunsProtobuf.CreateRunResponse);
  const request = new RunsProtobuf.SubmitCandidateRangeBatchRequest().setSubmissionsList(Array.from({ length: 6 }, () =>
    new RunsProtobuf.SubmitCandidateRangeRequest()));
  const response = await postProtobuf(api.baseUrl, `/api/v1/runs/${run.runId}/results:batch`, request.serializeBinary(), { cookie: guest.cookie });
  assert.equal(response.status, 400);
  const error = await protobufObject(response, Protobuf.ApiError);
  assert.equal(error.code, "request_failed");
  assert.equal(service.pendingOutbox().length, 0);
});

test("missing cookies and foreign run owners cannot read or write run state", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service);
  const owner = await newGuest(api.baseUrl);
  const stranger = await newGuest(api.baseUrl);
  const created = await post(api.baseUrl, "/api/v1/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() }, owner.cookie);
  const { run } = await protobufObject(created, RunsProtobuf.CreateRunResponse);

  assert.equal((await post(api.baseUrl, "/api/v1/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() })).status, 401);
  assert.equal((await fetch(`${api.baseUrl}/api/v1/runs/${run.runId}`, { headers: { Accept: "application/protobuf" } })).status, 401);
  assert.equal((await fetch(`${api.baseUrl}/api/v1/runs/${run.runId}`, { headers: { Cookie: stranger.cookie, Accept: "application/protobuf" } })).status, 404);
  assert.equal((await fetch(`${api.baseUrl}/api/v1/runs/${run.runId}/evidence/hidden/winners`, { headers: { Cookie: stranger.cookie, Accept: "application/protobuf" } })).status, 404);
  assert.equal((await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, stranger.cookie, undefined, "foreign")).status, 404);
  assert.equal((await postProtobuf(api.baseUrl, `/api/v1/runs/${run.runId}/results`, new Uint8Array(),
    { cookie: stranger.cookie })).status, 404);
  const ignoredUnknownField = await post(api.baseUrl, "/api/v1/runs", {
    campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString(), guestId: "owner-controlled-id",
  }, stranger.cookie);
  assert.equal(ignoredUnknownField.status, 201, "unknown Protobuf fields are ignored; they cannot choose the server-authenticated guest identity");
});

test("same-origin enforcement and request body cap reject unsafe writes", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service, { maxRequestBytes: 256 });
  const emptyGuestRequest = new Protobuf.GuestSessionRequest().serializeBinary();
  const wrongOrigin = await postProtobuf(api.baseUrl, "/api/v1/guest-session", emptyGuestRequest, { origin: "http://attacker.example" });
  assert.equal(wrongOrigin.status, 403);
  const large = await postProtobuf(api.baseUrl, "/api/v1/guest-session", new Uint8Array(512));
  assert.equal(large.status, 413);
  assert.match(large.headers.get("cache-control") ?? "", /no-store/);
});

test("versioned API rejects non-Protobuf and malformed Protobuf payloads", async context => {
  const h = await harness(context);
  const service = h.makeService(); installCampaign(service);
  const api = await h.makeApi(service);
  const guest = await newGuest(api.baseUrl);
  const wrongType = await fetch(`${api.baseUrl}/api/v1/runs`, { method: "POST", headers: {
    Accept: "application/protobuf", "Content-Type": "application/json", Origin: api.baseUrl, Cookie: guest.cookie,
  }, body: JSON.stringify({ campaignId: "campaign-1" }) });
  assert.equal(wrongType.status, 415);
  const wrongTypeError = await protobufObject(wrongType, Protobuf.ApiError);
  assert.equal(wrongTypeError.code, "unsupported_media_type");
  const malformed = await postProtobuf(api.baseUrl, "/api/v1/guest-session", new Uint8Array([0xff]));
  assert.equal(malformed.status, 400);
  const malformedError = await protobufObject(malformed, Protobuf.ApiError);
  assert.equal(malformedError.code, "malformed_protobuf");
});

test("server-issued guest cookie resolves after server and database reopen", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const firstApi = await h.makeApi(service);
  const guest = await newGuest(firstApi.baseUrl);
  const created = await post(firstApi.baseUrl, "/api/v1/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() }, guest.cookie);
  const { run } = await protobufObject(created, RunsProtobuf.CreateRunResponse);
  const tokenHash = createHash("sha256").update(guest.token).digest("hex");
  assert.ok(service.guestForTokenHash(tokenHash));
  await firstApi.close();
  service.close();

  const reopenedService = h.makeService();
  assert.ok(reopenedService.guestForTokenHash(tokenHash));
  const reopenedApi = await h.makeApi(reopenedService);
  const status = await fetch(`${reopenedApi.baseUrl}/api/v1/runs/${run.runId}`, { headers: { Cookie: guest.cookie, Accept: "application/protobuf" } });
  assert.equal(status.status, 200);
  assert.match(status.headers.get("cache-control") ?? "", /no-store/);
});

test("result acknowledgement is backed by durable receipt and ingestion outbox", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service);
  const guest = await newGuest(api.baseUrl);
  const created = await post(api.baseUrl, "/api/v1/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() }, guest.cookie);
  const { run } = await protobufObject(created, RunsProtobuf.CreateRunResponse);
  const lease = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "durable-lease");
  const { assignmentsList } = await protobufObject(lease, RunsProtobuf.LeaseCandidateRangesResponse);
  const assignment = expandProtobufAssignment(assignmentsList[0]!);
  const result = cycleReport(assignment);
  const response = await post(api.baseUrl, `/api/runs/${run.runId}/results:batch`, {
    submissions: [{ submissionId: "durable-http-result", assignment, result }],
  }, guest.cookie);
  assert.equal(response.status, 200);
  assert.equal(service.getReceipt("durable-http-result")?.validation, "pending");
  assert.deepEqual(service.pendingOutbox().map(item => item.kind), ["ingest-submission"]);
  await api.close();
  service.close();

  const reopened = h.makeService();
  const reopenedApi = await h.makeApi(reopened);
  const status = await fetch(`${reopenedApi.baseUrl}/api/v1/runs/${run.runId}`, { headers: { Cookie: guest.cookie, Accept: "application/protobuf" } });
  assert.equal(status.status, 200);
  const statusBody = await protobufObject(status, RunsProtobuf.ReadRunResponse);
  assert.deepEqual(statusBody.receiptsList.map(item => [item.submissionId, item.validation]), [["durable-http-result", RunsProtobuf.SubmissionValidation.SUBMISSION_VALIDATION_PENDING]]);
  assert.deepEqual(reopened.pendingOutbox().map(item => item.kind), ["ingest-submission"]);
});

test("browser and shared canonical result bytes have exact parity", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service);
  const guest = await newGuest(api.baseUrl);
  const created = await post(api.baseUrl, "/api/v1/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() }, guest.cookie);
  const { run } = await protobufObject(created, RunsProtobuf.CreateRunResponse);
  const lease = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "canonical-parity");
  const { assignmentsList } = await protobufObject(lease, RunsProtobuf.LeaseCandidateRangesResponse);
  const assignment = expandProtobufAssignment(assignmentsList[0]!);
  const result = cycleReport(assignment);
  assert.equal(browserCanonicalBytes(result, assignment), canonicalUnitResultBytes({ ...result, validation: {
    report: "reported", winnerReplay: "pending", assurance: "unselected",
  } }, assignment));
  await api.close();
});

test("run pause, resume, stop and expiry expose distinct lease outcomes and outstanding work", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service);
  const guest = await newGuest(api.baseUrl);
  const created = await post(api.baseUrl, "/api/v1/runs", { campaignId: "campaign-1", candidateAllowance: (CANDIDATE_RANGE_SIZE * 4n).toString() }, guest.cookie);
  const { run } = await protobufObject(created, RunsProtobuf.CreateRunResponse);
  const lease = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "before-pause");
  const { assignmentsList } = await protobufObject(lease, RunsProtobuf.LeaseCandidateRangesResponse);
  const assignment = expandProtobufAssignment(assignmentsList[0]!);
  assert.equal((await post(api.baseUrl, `/api/runs/${run.runId}/pause`, {}, guest.cookie)).status, 200);
  const pausedLease = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "paused-request");
  assert.equal((await protobufObject(pausedLease, RunsProtobuf.LeaseCandidateRangesResponse)).outcome, RunsProtobuf.LeaseOutcome.LEASE_OUTCOME_PAUSED);
  assert.equal((await post(api.baseUrl, `/api/runs/${run.runId}/resume`, {}, guest.cookie)).status, 200);
  const status = await fetch(`${api.baseUrl}/api/v1/runs/${run.runId}`, { headers: { Cookie: guest.cookie, Accept: "application/protobuf" } });
  const body = await protobufObject(status, RunsProtobuf.ReadRunResponse);
  assert.equal(body.run.state, RunsProtobuf.RunState.RUN_STATE_ACTIVE);
  assert.deepEqual(body.outstandingLeasesList.map(item => item.jobId), [assignment.jobId]);
  assert.equal((await post(api.baseUrl, `/api/runs/${run.runId}/stop`, {}, guest.cookie)).status, 200);
  const afterStop = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "stopped-request");
  assert.equal((await protobufObject(afterStop, RunsProtobuf.LeaseCandidateRangesResponse)).outcome, RunsProtobuf.LeaseOutcome.LEASE_OUTCOME_STOPPED);
  const stoppedStatus = await fetch(`${api.baseUrl}/api/v1/runs/${run.runId}`, { headers: { Cookie: guest.cookie, Accept: "application/protobuf" } });
  const stopped = await protobufObject(stoppedStatus, RunsProtobuf.ReadRunResponse);
  assert.equal(stopped.run.state, RunsProtobuf.RunState.RUN_STATE_STOPPED);
  assert.equal(stopped.run.allocatedCandidates, "0");
  assert.deepEqual(stopped.outstandingLeasesList, []);

  const timed = await post(api.baseUrl, "/api/v1/runs", {
    campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString(), stopCondition: { kind: "deadline", deadlineAt: new Date(h.now.value + 1_000).toISOString() },
  }, guest.cookie);
  const { run: timedRun } = await protobufObject(timed, RunsProtobuf.CreateRunResponse);
  h.now.value += 1_000;
  const expiredStatus = await fetch(`${api.baseUrl}/api/v1/runs/${timedRun.runId}`, { headers: { Cookie: guest.cookie, Accept: "application/protobuf" } });
  assert.equal((await protobufObject(expiredStatus, RunsProtobuf.ReadRunResponse)).run.state, RunsProtobuf.RunState.RUN_STATE_EXPIRED);
  const expiredLease = await post(api.baseUrl, `/api/runs/${timedRun.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "after-deadline");
  assert.equal((await protobufObject(expiredLease, RunsProtobuf.LeaseCandidateRangesResponse)).outcome, RunsProtobuf.LeaseOutcome.LEASE_OUTCOME_EXPIRED);
});

test("server applies fixed one-day leases, caps reservations, and rejects expired generations", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service, { maxOutstandingUnitsPerRun: 1, maxOutstandingCandidatesPerRun: CANDIDATE_RANGE_SIZE.toString() });
  const configResponse = await fetch(`${api.baseUrl}/api/v1/config`, { headers: { Accept: "application/protobuf" } });
  const apiConfig = Protobuf.ConfigurationResponse.deserializeBinary(new Uint8Array(await configResponse.arrayBuffer())).toObject();
  assert.deepEqual(apiConfig, { maxLeaseDurationMs: "86400000",
    maxOutstandingUnits: 1, maxOutstandingCandidates: CANDIDATE_RANGE_SIZE.toString() });
  const guest = await newGuest(api.baseUrl);
  const run = await protobufObject(await post(api.baseUrl, "/api/v1/runs", { campaignId: "campaign-1", candidateAllowance: (CANDIDATE_RANGE_SIZE * 2n).toString() }, guest.cookie), RunsProtobuf.CreateRunResponse);
  const request = { requestedRanges: 1 };
  const firstResponse = await post(api.baseUrl, `/api/runs/${run.run.runId}/lease`, request, guest.cookie, undefined, "one-reservation");
  const firstWire = await protobufObject(firstResponse, RunsProtobuf.LeaseCandidateRangesResponse);
  const first = { ...firstWire, assignment: expandAssignment(firstWire.assignmentsList[0]!) };
  assert.equal(first.outcome, RunsProtobuf.LeaseOutcome.LEASE_OUTCOME_LEASED);
  assert.equal(BigInt(first.assignment.interval.endId) - BigInt(first.assignment.interval.startId), CANDIDATE_RANGE_SIZE);
  // The client no longer supplies an idempotency key. A second allocation
  // request is a fresh request and waits at the one-reservation limit.
  const capped = await post(api.baseUrl, `/api/runs/${run.run.runId}/lease`, request, guest.cookie);
  const cappedBody = await protobufObject(capped, RunsProtobuf.LeaseCandidateRangesResponse);
  assert.equal(cappedBody.outcome, RunsProtobuf.LeaseOutcome.LEASE_OUTCOME_WAITING);
  assert.equal(cappedBody.waitingReason, RunsProtobuf.LeaseWaitingReason.LEASE_WAITING_REASON_RESERVATION_LIMIT);
  const held = await protobufObject(await fetch(`${api.baseUrl}/api/v1/runs/${run.run.runId}`, { headers: { Cookie: guest.cookie, Accept: "application/protobuf" } }), RunsProtobuf.ReadRunResponse);
  assert.deepEqual({ outstandingUnits: held.outstandingUnits, outstandingCandidates: held.outstandingCandidates },
    { outstandingUnits: 1, outstandingCandidates: CANDIDATE_RANGE_SIZE.toString() });

  assert.equal((await fetch(`${api.baseUrl}/api/v1/runs/${run.run.runId}/renew`, { method: "POST",
    headers: { Cookie: guest.cookie, Origin: api.baseUrl, Accept: "application/protobuf", "Content-Type": "application/protobuf" }, body: new Uint8Array() })).status, 404,
    "the HTTP adapter does not expose a renewal action");

  h.now.value += 86_400_001;
  const late = await post(api.baseUrl, `/api/runs/${run.run.runId}/results:batch`, {
    submissions: [{ submissionId: "expired-generation-result", assignment: first.assignment,
      result: cycleReport(first.assignment) }],
  }, guest.cookie);
  assert.equal(late.status, 200);
  const lateOutcome = (await protobufObject(late, RunsProtobuf.SubmitCandidateRangeBatchResponse)).outcomesList[0]!;
  assert.equal(lateOutcome.status, RunsProtobuf.BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED);
  const replacement = await protobufObject(await post(api.baseUrl, `/api/runs/${run.run.runId}/lease`, request,
    guest.cookie, undefined, "replacement-after-expiry"), RunsProtobuf.LeaseCandidateRangesResponse);
  const replacementAssignment = expandAssignment(replacement.assignmentsList[0]!);
  assert.equal(replacement.outcome, RunsProtobuf.LeaseOutcome.LEASE_OUTCOME_LEASED);
  assert.deepEqual(replacementAssignment.interval, first.assignment.interval);
  assert.ok(BigInt(replacementAssignment.lease.generation) > BigInt(first.assignment.lease.generation));
});

test("local OAuth routes bind the initiating guest and require its account for campaign APIs", async context => {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-oauth-http-"));
  const databasePath = join(directory, "oauth.sqlite");
  const service = new LocalDomainService(databasePath, { idFactory: (() => { let id = 0; return () => `oauth-id-${++id}`; })() });
  const accountStore = new SqliteAccountStore(databasePath);
  const accounts = new AccountService(accountStore);
  let githubSubject=987654;
  let nextRandom = 0;
  const oidcHelpers = {
    randomPKCECodeVerifier: () => "v".repeat(43),
    calculatePKCECodeChallenge: async (verifier: string) => `challenge-${verifier}`,
  } as unknown as typeof import("openid-client");
  const loginForOrigin = (origin: string) => new AccountLoginService({ store: accountStore, accounts,
    config: { publicOrigin: origin, github: { clientId: "test-client", clientSecret: "test-secret" } },
    tokenFactory: () => "a".repeat(43), randomValue: () => `${String(++nextRandom).padStart(43, "s")}`,
    openidClient: async () => oidcHelpers,
    fetch: async (input, init) => {
      const url = String(input);
      if (url === "https://github.com/login/oauth/access_token") {
        assert.equal(init?.method, "POST");
        return new Response(JSON.stringify({ access_token: "provider-token-never-stored" }), { status: 200,
          headers: { "content-type": "application/json" } });
      }
      if (url === "https://api.github.com/user") {
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer provider-token-never-stored");
        return new Response(JSON.stringify({ id: githubSubject, login: "mutable-name", email: "ignored@example.test" }), { status: 200,
          headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected OAuth fetch: ${url}`);
    },
  });
  installCampaign(service);
  const server = createLocalApiServer(service, { accountAuth: { accounts, loginForOrigin },
    idFactory: (() => { let id = 0; return () => `oauth-run-${++id}`; })(), tokenFactory: () => "g".repeat(43) });
  const address = await listenLocalApi(server);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  context.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    accountStore.close(); service.close(); await rm(directory, { recursive: true, force: true });
  });

  const guest = await newGuest(baseUrl);
  const guestId = await service.guestForTokenHash(createHash("sha256").update(guest.token).digest("hex"));
  assert.ok(guestId);
  const runResponse = await post(baseUrl, "/api/v1/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() }, guest.cookie);
  assert.equal(runResponse.status, 401, "a guest session alone cannot reserve campaign work");

  const start = await fetch(`${baseUrl}/api/account/github/start`, { method: "POST", redirect: "manual",
    headers: { Origin: baseUrl, "Content-Type": "application/x-www-form-urlencoded", Cookie: guest.cookie } });
  assert.equal(start.status, 303, await start.clone().text());
  const providerUrl = new URL(start.headers.get("location")!);
  const state = providerUrl.searchParams.get("state")!;
  const originMismatch = await fetch(`${baseUrl}/api/account/github/start`, { method: "POST", redirect: "manual",
    headers: { Origin: "http://localhost", "Content-Type": "application/json", Cookie: guest.cookie }, body: "{}" });
  assert.equal(originMismatch.status, 403);

  const callback = `${baseUrl}/api/account/callback/github?state=${encodeURIComponent(state)}&code=fixture-code`;
  const missingGuestCookie = await fetch(callback, { redirect: "manual" });
  assert.equal(missingGuestCookie.status, 400, "cookie-less callback cannot consume a guest-bound attempt");
  const completed = await fetch(callback, { redirect: "manual", headers: { Cookie: guest.cookie, Accept: "application/protobuf" } });
  assert.equal(completed.status, 303);
  assert.equal(completed.headers.get("location"), "/");
  const accountCookie = completed.headers.get("set-cookie")!;
  assert.match(accountCookie, /^p18_account=a{43};/);
  assert.match(accountCookie, /HttpOnly/); assert.match(accountCookie, /Secure/); assert.match(accountCookie, /SameSite=Lax/);
  const accountToken = accountCookie.split(";", 1)[0]!.slice("p18_account=".length);
  assert.equal(await accountStore.accountForGuest(guestId), await accounts.accountForSession(accountSessionTokenHash(accountToken)));

  const authorizedRun = await post(baseUrl, "/api/v1/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() },
    `${guest.cookie}; p18_account=${accountToken}`);
  assert.equal(authorizedRun.status, 201, `${await authorizedRun.clone().text()}\na signed-in account can use the guest identity linked during OAuth`);
  const runId = (await protobufObject(authorizedRun, RunsProtobuf.CreateRunResponse)).run.runId;
  assert.equal(service.getRun(runId)?.guestId, guestId, "OAuth account membership retains the run's guest ownership");

  const session = await fetch(`${baseUrl}/api/v1/account/session`, { headers: { Cookie: `p18_account=${accountToken}`, Accept: "application/protobuf" } });
  assert.equal(session.status, 200);
  const sessionBody = await protobufObject(session, Protobuf.AccountSessionResponse);
  assert.equal(sessionBody.authenticated, true);
  assert.match(sessionBody.robohashId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

  const survivorAccount=await accounts.accountForSession(accountSessionTokenHash(accountToken)); assert.ok(survivorAccount);
  githubSubject=987655;
  const other=await accounts.signIn({provider:"github",issuer:"https://github.com",subject:String(githubSubject)});
  assert.notEqual(other.accountId,survivorAccount);
  const linkStart=await fetch(`${baseUrl}/api/account/github/link/start`,{method:"POST",redirect:"manual",
    headers:{Origin:baseUrl,"Content-Type":"application/x-www-form-urlencoded",Cookie:`${guest.cookie}; p18_account=${accountToken}`} });
  assert.equal(linkStart.status,303);
  const linkProviderUrl=new URL(linkStart.headers.get("location")!);
  assert.equal(linkProviderUrl.searchParams.get("prompt"),"login","linking requests fresh provider authentication");
  const linkCookie=linkStart.headers.get("set-cookie")!.split(";",1)[0]!;
  const linkCallback=await fetch(`${baseUrl}/api/account/callback/github?state=${encodeURIComponent(linkProviderUrl.searchParams.get("state")!)}&code=fixture-code`,
    {redirect:"manual",headers:{Cookie:`${guest.cookie}; p18_account=${accountToken}; ${linkCookie}`} });
  assert.equal(linkCallback.status,303);
  assert.equal(linkCallback.headers.get("location"),"/api/account/merge/review");
  const mergeCookie=linkCallback.headers.get("set-cookie")!.split(",").find(cookie=>cookie.trim().startsWith("p18_merge="))!.split(";",1)[0]!;
  const review=await fetch(`${baseUrl}/api/account/merge/review`,{headers:{Cookie:`p18_account=${accountToken}; ${mergeCookie}`} });
  assert.equal(review.status,200); assert.match(await review.text(),/Confirm merge/);
  const merge=await fetch(`${baseUrl}/api/account/merge/confirm`,{method:"POST",headers:{Origin:baseUrl,"Content-Type":"application/json",
    Cookie:`p18_account=${accountToken}; ${mergeCookie}`},body:JSON.stringify({confirm:true})});
  assert.equal(merge.status,204);
  assert.equal((await accounts.accountForProvider({provider:"github",issuer:"https://github.com",subject:String(githubSubject)}))?.accountId,survivorAccount);
  assert.equal(await accounts.robohashIdForAccount(other.accountId),undefined);

  const logout = await post(baseUrl, "/api/v1/account/logout", {}, `p18_account=${accountToken}`);
  assert.equal(logout.status, 204); assert.match(logout.headers.get("set-cookie")!, /Max-Age=0/);
  const revoked = await fetch(`${baseUrl}/api/v1/account/session`, { headers: { Cookie: `p18_account=${accountToken}`, Accept: "application/protobuf" } });
  assert.equal(revoked.status, 401);
  const revokedMessage = await protobufObject(revoked, Protobuf.AccountSessionResponse);
  assert.equal(revokedMessage.authenticated, false);
  const replay = await fetch(callback, { redirect: "manual", headers: { Cookie: guest.cookie, Accept: "application/protobuf" } });
  assert.equal(replay.status, 400);
});
