import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CANDIDATE_RANGE_SIZE, canonicalUnitResultBytes, effectiveProgramLength, type AssignedInterval, type AssignedPrefix } from "../../../../shared/domain.ts";
import { AccountService } from "../../../../shared/account.ts";
import { AccountLoginService, accountSessionTokenHash } from "../../../../shared/account-login.ts";
import type { ContributionSnapshot } from "../../../../shared/contribution.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";
import { SqliteAccountStore } from "../../src/auth/account-store.ts";
import { SqliteNativeDeviceAuth } from "../../src/auth/native-device-auth.ts";
import { createLocalApiServer, listenLocalApi } from "../../src/server/http-api.ts";
import Protobuf from "../../../../shared/generated/proto/longest_string/v1/transport_pb.js";
import RunsProtobuf from "../../../../shared/generated/proto/longest_string/v1/runs_pb.js";
import { canonicalUnitResultBytes as browserCanonicalBytes } from "../../../browser/canonical-result.js";
import { createRunApi } from "../../../browser/run-api.js";
import { receiptMatchesPayload } from "../../../browser/upload-queue.js";

interface Harness {
  now: { value: number };
  makeService(): LocalDomainService;
  makeApi(service: LocalDomainService, options?: { maxRequestBytes?: number; maxOutstandingUnitsPerAccount?: number;
    maxOutstandingCandidatesPerAccount?: string;
    staticDirectory?: string;
    contributions?: { readSnapshot(limit?: number): Promise<ContributionSnapshot | undefined> | ContributionSnapshot | undefined;
      readSnapshotMembership?(limit?: number): Array<{accountId:string;rank:number}> | undefined };
    winnerReads?: { readPublic(memberships:Array<{accountId:string;rank:number}>,limit?:number):unknown[]; readAccount(accountId:string,limit?:number):unknown[];
      readCurrentWinners?(campaigns:Array<{campaignId:string;evaluator:{semanticsRevision:string}}>):Array<{programLength:number;winners:any[]}> };
    accountAuth?: any; nativeDeviceAuth?: SqliteNativeDeviceAuth }): Promise<{ baseUrl: string; close(): Promise<void> }>;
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
  const makeApi = async (service: LocalDomainService, options: { maxRequestBytes?: number; maxOutstandingUnitsPerAccount?: number;
    maxOutstandingCandidatesPerAccount?: string;
    staticDirectory?: string;
    contributions?: { readSnapshot(limit?: number): Promise<ContributionSnapshot | undefined> | ContributionSnapshot | undefined;
      readSnapshotMembership?(limit?: number): Array<{accountId:string;rank:number}> | undefined };
    winnerReads?: { readPublic(memberships:Array<{accountId:string;rank:number}>,limit?:number):unknown[]; readAccount(accountId:string,limit?:number):unknown[] };
    accountAuth?: any; nativeDeviceAuth?: SqliteNativeDeviceAuth } = {}) => {
    const server = createLocalApiServer(service, {
      ...options,
      idFactory: () => `api-id-${++id}`,
      tokenFactory: () => `opaque_account_token_${++session}_abcdefghijklmnopqrstuvwx`,
      emailAuth: { handler: async () => new Response(null, { status: 404 }), accountForRequest: async headers => {
        const token = headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith("p18_account="))?.slice("p18_account=".length);
        return token || undefined;
      } },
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
  await mkdir(join(staticDirectory, "chunks"));
  await writeFile(join(staticDirectory, "chunks", "models-DIBbus4s.js"), "export const models = true;");
  await writeFile(join(staticDirectory, "chunks", "three.module-DBtdwdAP.js"), "export const three = true;");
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
  const chunk = await fetch(`${api.baseUrl}/chunks/models-DIBbus4s.js`);
  assert.equal(chunk.status, 200, "lazily loaded Vite chunks are served");
  assert.match(await chunk.text(), /models = true/);
  assert.equal((await fetch(`${api.baseUrl}/chunks/three.module-DBtdwdAP.js`)).status, 200, "chunk names may contain dots");
  assert.equal((await fetch(`${api.baseUrl}/chunks/..models-abc.js`)).status, 404);
  assert.equal((await fetch(`${api.baseUrl}/chunks/../index.html`)).status, 200, "the URL is normalized before the allowlist");
  assert.equal((await fetch(`${api.baseUrl}/chunks/nested/models-abc.js`)).status, 404);
  assert.equal((await fetch(`${api.baseUrl}/chunks/models-abc.map`)).status, 404);
});

test("native device authorization approves a worker and bearer credentials are restricted to campaign APIs", async context => {
  const h = await harness(context), service = h.makeService();
  installCampaign(service);
  const nativeAuth = new SqliteNativeDeviceAuth(":memory:");
  context.after(() => nativeAuth.close());
  const api = await h.makeApi(service, { nativeDeviceAuth: nativeAuth });
  const create = await fetch(`${api.baseUrl}/api/native/device-authorization`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceName: "Test desktop" }),
  });
  assert.equal(create.status, 200);
  const authorization = await create.json() as { deviceCode: string; userCode: string };
  assert.equal((await fetch(`${api.baseUrl}/api/native/device/verify?user_code=${authorization.userCode}`)).status, 200);
  const approve = await fetch(`${api.baseUrl}/api/native/device/approve`, {
    method: "POST", headers: { Origin: api.baseUrl, Cookie: "p18_account=test-account",
      "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ user_code: authorization.userCode, approved: "yes" }),
  });
  assert.equal(approve.status, 200);
  const tokenResponse = await fetch(`${api.baseUrl}/api/native/device-token`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ grantType: "urn:ietf:params:oauth:grant-type:device_code", deviceCode: authorization.deviceCode }),
  });
  assert.equal(tokenResponse.status, 200);
  const token = await tokenResponse.json() as { accessToken: string; refreshToken: string; accountId: string; scope: string };
  assert.equal(token.accountId, "test-account");
  assert.match(token.scope, /campaign:lease/);

  const identity = new RunsProtobuf.EvaluatorIdentity().setSemanticsRevision("machine-1").setBuildId("native-build-1");
  const leaseRequest = new RunsProtobuf.LeaseCandidateRangesRequest().setRequestId("native-request").setRequestedRanges(1)
    .setSupportedEvaluatorsList([identity]);
  const leased = await fetch(`${api.baseUrl}/api/v1/campaigns/campaign-1/leases`, {
    method: "POST", headers: { Accept: "application/protobuf", "Content-Type": "application/protobuf",
      Authorization: `Bearer ${token.accessToken}` }, body: leaseRequest.serializeBinary(),
  });
  assert.equal(leased.status, 403, "unregistered native evaluator builds cannot lease work");
  const leaseError = Protobuf.ApiError.deserializeBinary(new Uint8Array(await leased.arrayBuffer())).toObject();
  assert.match(leaseError.message, /certified for the campaign/);

  service.certifyEvaluator({ campaignId: "campaign-1", semanticsRevision: "machine-1", buildId: "native-build-1",
    backend: "C++ CPU", platform: "macOS", reason: "Conformance suite passed", actorAccountId: "admin-account" });
  const approvedLease = await fetch(`${api.baseUrl}/api/v1/campaigns/campaign-1/leases`, {
    method: "POST", headers: { Accept: "application/protobuf", "Content-Type": "application/protobuf",
      Authorization: `Bearer ${token.accessToken}` },
    body: new RunsProtobuf.LeaseCandidateRangesRequest().setRequestId("native-request-approved").setRequestedRanges(1)
      .setSupportedEvaluatorsList([identity]).serializeBinary(),
  });
  assert.equal(approvedLease.status, 200);
  const approvedLeaseBytes = new Uint8Array(await approvedLease.arrayBuffer());
  const approvedBody = RunsProtobuf.LeaseCandidateRangesResponse.deserializeBinary(approvedLeaseBytes).toObject();
  assert.equal(approvedBody.assignmentsList[0]?.evaluator?.buildId, "native-build-1");
  const wrongCampaignLease = await fetch(`${api.baseUrl}/api/v1/campaigns/other-campaign/leases`, {
    method: "POST", headers: { Accept: "application/protobuf", "Content-Type": "application/protobuf",
      Authorization: `Bearer ${token.accessToken}` },
    body: new RunsProtobuf.LeaseCandidateRangesRequest().setRequestId("wrong-campaign-request").setRequestedRanges(1)
      .setSupportedEvaluatorsList([identity]).serializeBinary(),
  });
  assert.notEqual(wrongCampaignLease.status, 200, "native credentials cannot lease for an unavailable campaign");

  const otherDevice = nativeAuth.createAuthorization("Other account device");
  assert.equal(nativeAuth.approveUserCode("different-account", otherDevice.userCode, true), true);
  const otherGrant = nativeAuth.poll(otherDevice.deviceCode);
  assert.equal(otherGrant.status, "authorized");
  if (otherGrant.status !== "authorized") throw new Error("test fixture device was not authorized");
  const assignmentMessage = RunsProtobuf.LeaseCandidateRangesResponse.deserializeBinary(
    approvedLeaseBytes).getAssignmentsList()[0]!;
  const impossibleResult = new RunsProtobuf.CandidateRangeResult().setJobId(assignmentMessage.getJobId())
    .setCampaignId(assignmentMessage.getCampaignId()).setLeaseGeneration(assignmentMessage.getLease()!.getGeneration())
    .setEvaluator(assignmentMessage.getEvaluator()!).setOutcomes(new RunsProtobuf.OutcomeCounts()
      .setHalted("0").setCycled("0").setPruned(CANDIDATE_RANGE_SIZE.toString()).setErrors("0"));
  const foreignSubmission = new RunsProtobuf.SubmitCandidateRangeBatchRequest();
  foreignSubmission.addSubmissions(new RunsProtobuf.SubmitCandidateRangeRequest().setSubmissionId("foreign-account-submission")
    .setAssignment(assignmentMessage).setResult(impossibleResult));
  const foreignResponse = await fetch(`${api.baseUrl}/api/v1/campaigns/campaign-1/results:batch`, {
    method: "POST", headers: { Accept: "application/protobuf", "Content-Type": "application/protobuf",
      Authorization: `Bearer ${otherGrant.accessToken}` }, body: foreignSubmission.serializeBinary(),
  });
  assert.equal(foreignResponse.status, 200, await foreignResponse.clone().text());
  const foreignOutcomes = RunsProtobuf.SubmitCandidateRangeBatchResponse.deserializeBinary(
    new Uint8Array(await foreignResponse.arrayBuffer())).getOutcomesList();
  assert.equal(foreignOutcomes[0]?.getStatus(), RunsProtobuf.BatchSubmissionStatus.BATCH_SUBMISSION_STATUS_REJECTED,
    "a different account cannot submit another account's assignment");

  // The browser's own client sends a result with more ties than it lists, and the
  // receipt that comes back must match what was sent.
  const browserApi = createRunApi({ fetchImpl: async (path: string, init: any) => path.endsWith("/leases")
    ? new Response(approvedLeaseBytes, { headers: { "content-type": "application/protobuf" } })
    : fetch(`${api.baseUrl}${path}`, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token.accessToken}` } }) });
  const decodedLease = await browserApi.request("/api/v1/campaigns/campaign-1/leases", { requestedRanges: 1, requestId: "decode-only" });
  const tiedAssignment = decodedLease.assignments[0];
  const firstId = BigInt(tiedAssignment.interval.startId);
  const tiedResult = { protocolVersion: 3, kind: "unit-result", jobId: tiedAssignment.jobId, campaignId: tiedAssignment.campaignId,
    leaseGeneration: tiedAssignment.lease.generation, evaluator: tiedAssignment.evaluator,
    outcomes: { halted: CANDIDATE_RANGE_SIZE.toString(), cycled: "0", pruned: "0", errors: "0" },
    // The longest lists a range can have, when its prefix halts without reading any more.
    winnersByLength: Object.fromEntries(Array.from({ length: 9 }, (_, index) => {
      const length = index + 8, step = 16n ** BigInt(16 - length), ties = 15 * 16 ** index;
      const winners = Array.from({ length: 1100 }, (_, digit) => digit).filter(digit => digit % 16 !== 0)
        .slice(0, Math.min(ties, 1000)).map(digit => ({ id: (firstId + BigInt(digit) * step).toString() }));
      return [String(length), { bestScore: "172", winners, ...(ties > 1000 ? { tiedPrograms: String(ties) } : {}) }];
    })) };
  const tiedPayload = { submissionId: "tied-submission", assignment: tiedAssignment, result: tiedResult };
  const tiedReply = await browserApi.request("/api/v1/campaigns/campaign-1/results:batch", { submissions: [tiedPayload] });
  const tiedReceipt = tiedReply.outcomes[0].receipt;
  assert.equal(tiedReceipt?.result.winnersByLength["16"].tiedPrograms, String(15 * 16 ** 8), JSON.stringify(tiedReply.outcomes[0]).slice(0, 300));
  assert.equal(receiptMatchesPayload(tiedReceipt, tiedPayload), true);
  assert.deepEqual(service.listCertifiedEvaluators("campaign-1").map(item => item.backend), ["C++ CPU"]);
  assert.equal(service.revokeEvaluator({ campaignId: "campaign-1", semanticsRevision: "machine-1", buildId: "native-build-1",
    reason: "Revoked by test", actorAccountId: "admin-account" }), true);
  const afterRevoke = await fetch(`${api.baseUrl}/api/v1/campaigns/campaign-1/leases`, {
    method: "POST", headers: { Accept: "application/protobuf", "Content-Type": "application/protobuf",
      Authorization: `Bearer ${token.accessToken}` },
    body: new RunsProtobuf.LeaseCandidateRangesRequest().setRequestId("native-request-after-revoke").setRequestedRanges(1)
      .setSupportedEvaluatorsList([identity]).serializeBinary(),
  });
  assert.equal(afterRevoke.status, 403, "revoked evaluator builds cannot receive new leases");

  const accountSession = await fetch(`${api.baseUrl}/api/v1/account/session`, {
    headers: { Accept: "application/protobuf", Authorization: `Bearer ${token.accessToken}` },
  });
  assert.equal(accountSession.status, 401, "native campaign credentials must not authenticate unrelated account routes");
  const revoked = await fetch(`${api.baseUrl}/api/native/device-revoke`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: token.refreshToken }) });
  assert.equal(revoked.status, 204);
  assert.equal(nativeAuth.accountForAccessToken(token.accessToken), undefined, "revocation invalidates access tokens immediately");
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

test("current winners route encodes the grouped winner response", async context => {
  const h = await harness(context), service = h.makeService();
  installCampaign(service, 16);
  const api = await h.makeApi(service, { winnerReads: {
    readPublic: () => [], readAccount: () => [],
    readCurrentWinners: () => [{ programLength: 4, winners: [{ program: "8888", candidateId: "34952", outputLength: "19",
      semanticsRevision: "machine-1", candidateRange: { startId: "0", endId: CANDIDATE_RANGE_SIZE.toString() }, contributors: [] }] }],
  } });
  const response = await fetch(`${api.baseUrl}/api/v1/leaderboard/current-winners`, { headers: { Accept: "application/protobuf" } });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await protobufObject(response, Protobuf.CurrentWinnerLeaderboardResponse);
  assert.equal(body.lengthsList.length, 1);
  assert.equal(body.lengthsList[0]?.programLength, 4);
  assert.deepEqual(body.lengthsList[0]?.winnersList.map(winner => [winner.program, winner.candidateId, winner.outputLength]),
    [["8888", "34952", "19"]]);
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

let accountCookieSequence = 0;
async function newAccount(_baseUrl: string): Promise<{ cookie: string; token: string }> {
  const token = `test-account-${++accountCookieSequence}`;
  return { cookie: `p18_account=${token}`, token };
}

test("account campaign routes require authentication and lease requests are idempotent per account", async context => {
  const h = await harness(context), service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service), account = await newAccount(api.baseUrl), other = await newAccount(api.baseUrl);
  const request = (requestId: string) => new RunsProtobuf.LeaseCandidateRangesRequest()
    .setRequestedRanges(1).setRequestId(requestId).serializeBinary();
  const unauthenticated = await postProtobuf(api.baseUrl, "/api/v1/campaigns/campaign-1/leases", request("missing"));
  assert.equal(unauthenticated.status, 401);
  assert.equal((await postProtobuf(api.baseUrl, "/api/v1/runs", new Uint8Array(), { cookie: account.cookie })).status, 404,
    "run creation is not part of the HTTP API");
  const first = await postProtobuf(api.baseUrl, "/api/v1/campaigns/campaign-1/leases", request("shared-id"), { cookie: account.cookie });
  assert.equal(first.status, 200, await first.clone().text());
  const firstBody = await protobufObject(first, RunsProtobuf.LeaseCandidateRangesResponse);
  assert.equal(firstBody.outcome, RunsProtobuf.LeaseOutcome.LEASE_OUTCOME_LEASED);
  const retry = await postProtobuf(api.baseUrl, "/api/v1/campaigns/campaign-1/leases", request("shared-id"), { cookie: account.cookie });
  const retryBody = await protobufObject(retry, RunsProtobuf.LeaseCandidateRangesResponse);
  assert.deepEqual(retryBody.assignmentsList, firstBody.assignmentsList);
  const independent = await postProtobuf(api.baseUrl, "/api/v1/campaigns/campaign-1/leases", request("shared-id"), { cookie: other.cookie });
  const independentBody = await protobufObject(independent, RunsProtobuf.LeaseCandidateRangesResponse);
  assert.equal(independentBody.outcome, RunsProtobuf.LeaseOutcome.LEASE_OUTCOME_LEASED);
  assert.notEqual(independentBody.assignmentsList[0]?.jobId, firstBody.assignmentsList[0]?.jobId);
});

test("campaign status reports account-owned leases and receipts without run state", async context => {
  const h = await harness(context), service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service), account = await newAccount(api.baseUrl);
  const request = new RunsProtobuf.LeaseCandidateRangesRequest().setRequestedRanges(1).setRequestId("status-request");
  const response = await postProtobuf(api.baseUrl, "/api/v1/campaigns/campaign-1/leases", request.serializeBinary(), { cookie: account.cookie });
  const leased = await protobufObject(response, RunsProtobuf.LeaseCandidateRangesResponse);
  assert.equal(leased.assignmentsList.length, 1);
  const statusResponse = await fetch(`${api.baseUrl}/api/v1/campaigns/campaign-1`, {
    headers: { Cookie: account.cookie, Accept: "application/protobuf" },
  });
  assert.equal(statusResponse.status, 200);
  const status = await protobufObject(statusResponse, RunsProtobuf.ReadAccountCampaignResponse);
  assert.equal(status.outstandingUnits, 1);
  assert.equal(status.outstandingCandidates, CANDIDATE_RANGE_SIZE.toString());
  assert.equal(status.outstandingLeasesList[0]?.jobId, leased.assignmentsList[0]?.jobId);
  assert.equal(Object.hasOwn(status, "run"), false);
});

test("campaign route enforces account-wide limits and fresh IDs recover expired ranges", async context => {
  const h = await harness(context), service = h.makeService();
  installCampaign(service);
  service.createCampaign({ campaignId: "campaign-2", length: 16, evaluator: { semanticsRevision: "machine-1", buildId: "build-1" } });
  const api = await h.makeApi(service, { maxOutstandingUnitsPerAccount: 1 }), account = await newAccount(api.baseUrl);
  const lease = async (campaign: string, requestId: string) => {
    const message = new RunsProtobuf.LeaseCandidateRangesRequest().setRequestedRanges(1).setRequestId(requestId);
    return postProtobuf(api.baseUrl, `/api/v1/campaigns/${campaign}/leases`, message.serializeBinary(), { cookie: account.cookie });
  };
  const first = await lease("campaign-1", "expiry-first");
  const firstBody = await protobufObject(first, RunsProtobuf.LeaseCandidateRangesResponse);
  assert.equal(firstBody.assignmentsList.length, 1);
  const blocked = await lease("campaign-2", "while-limited");
  const blockedBody = await protobufObject(blocked, RunsProtobuf.LeaseCandidateRangesResponse);
  assert.equal(blockedBody.waitingReason, RunsProtobuf.LeaseWaitingReason.LEASE_WAITING_REASON_RESERVATION_LIMIT);
  h.now.value += 86_400_001;
  const fresh = await lease("campaign-1", "fresh-after-expiry");
  const freshBody = await protobufObject(fresh, RunsProtobuf.LeaseCandidateRangesResponse);
  assert.equal(freshBody.assignmentsList[0]?.prefix, firstBody.assignmentsList[0]?.prefix);
});
