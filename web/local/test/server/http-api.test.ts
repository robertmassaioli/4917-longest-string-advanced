import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CANDIDATE_RANGE_SIZE, canonicalUnitResultBytes, type AssignedInterval, type AssignedPrefix } from "../../../../shared/domain.ts";
import { AccountService } from "../../../../shared/account.ts";
import { AccountLoginService, accountSessionTokenHash } from "../../../../shared/account-login.ts";
import type { ContributionSnapshot } from "../../../../shared/contribution.ts";
import { hashUnitResult, LocalDomainService } from "../../src/server/local-service.ts";
import { SqliteAccountStore } from "../../src/auth/account-store.ts";
import { createLocalApiServer, listenLocalApi } from "../../src/server/http-api.ts";
import { canonicalUnitResultBytes as browserCanonicalBytes } from "../../../browser/canonical-result.js";

interface Harness {
  now: { value: number };
  makeService(): LocalDomainService;
  makeApi(service: LocalDomainService, options?: { maxRequestBytes?: number; maxOutstandingUnitsPerRun?: number;
    maxOutstandingCandidatesPerRun?: string; maxCandidatesPerUnit?: string; leaseDurationMs?: number; leaseRenewalIntervalMs?: number;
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
    maxOutstandingCandidatesPerRun?: string; maxCandidatesPerUnit?: string; leaseDurationMs?: number; leaseRenewalIntervalMs?: number;
    staticDirectory?: string;
    contributions?: { readSnapshot(limit?: number): Promise<ContributionSnapshot | undefined> | ContributionSnapshot | undefined;
      readSnapshotMembership?(limit?: number): Array<{accountId:string;rank:number}> | undefined };
    winnerReads?: { readPublic(memberships:Array<{accountId:string;rank:number}>,limit?:number):unknown[]; readAccount(accountId:string,limit?:number):unknown[] };
    accountAuth?: any } = {}) => {
    const server = createLocalApiServer(service, {
      maxCandidatesPerUnit: CANDIDATE_RANGE_SIZE.toString(),
      leaseDurationMs: 30_000,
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

test("campaign listing exposes only provisioned campaign evaluator metadata", async context => {
  const h = await harness(context), service = h.makeService();
  installCampaign(service, 6);
  const api = await h.makeApi(service);
  const response = await fetch(`${api.baseUrl}/api/campaigns`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { items: [{ campaignId: "campaign-1", length: 6,
    evaluator: { semanticsRevision: "machine-1", buildId: "build-1" } }] });
});

test("public contribution route returns a cookie-free not-ready snapshot and bounds its limit", async context => {
  const h = await harness(context), service = h.makeService();
  const limits: number[] = [];
  const api = await h.makeApi(service, { contributions: { readSnapshot: limit => { limits.push(limit ?? 100); return undefined; } } });
  const response = await fetch(`${api.baseUrl}/api/leaderboard/contributions?limit=900`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { refreshedAtMs: 0, rows: [] });
  assert.deepEqual(limits, [500]);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal((await fetch(`${api.baseUrl}/api/leaderboard/contributions?limit=0`)).status, 400);
  const failingApi = await h.makeApi(service, { contributions: { readSnapshot: () => { throw new Error("storage unavailable"); } } });
  assert.equal((await fetch(`${failingApi.baseUrl}/api/leaderboard/contributions`)).status, 503);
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
  const publicResponse = await fetch(`${api.baseUrl}/api/leaderboard/winners?limit=900`);
  assert.equal(publicResponse.status,200);
  const publicJson = await publicResponse.json() as {refreshedAtMs:number;rows:unknown[]};
  assert.equal(publicJson.refreshedAtMs,123);
  assert.equal(publicJson.rows.length,20);
  assert.equal(JSON.stringify(publicJson).includes("private-account"),false);
  assert.deepEqual(publicFields,[{accountId:"private-account",rank:1}]);
  assert.equal((await fetch(`${api.baseUrl}/api/leaderboard/winners?limit=0`)).status,400);
  assert.equal((await fetch(`${api.baseUrl}/api/account/winners`)).status,401);
  const personalResponse = await fetch(`${api.baseUrl}/api/account/winners`, {headers:{Cookie:"p18_account=personal-token"}});
  assert.equal(personalResponse.status,200);
  const personalJson = await personalResponse.json() as {rows:Array<Record<string,unknown>>};
  assert.deepEqual(personalJson,{rows:personal});
  assert.equal("alias" in personalJson.rows[0]!,false);
  assert.equal("contributionRank" in personalJson.rows[0]!,false);
});

test("evidence summary avoids winners and nested route pages a large tie set", async context => {
  const h = await harness(context), service = h.makeService();
  installCampaign(service, 16);
  const api = await h.makeApi(service), guest = await newGuest(api.baseUrl);
  const rangeSize = CANDIDATE_RANGE_SIZE;
  const created = await post(api.baseUrl, "/api/runs", { campaignId: "campaign-1", candidateAllowance: rangeSize.toString() }, guest.cookie);
  const { run } = await created.json() as { run: { runId: string } };
  const leased = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "large-tie");
  assert.equal(leased.status, 200, await leased.clone().text());
  const { assignments } = await leased.json() as { assignments: Array<AssignedInterval | AssignedPrefix> };
  const assignment = assignments[0] && expandAssignment(assignments[0]);
  assert.ok(assignment);
  const result = { protocolVersion: 1, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
    runId: assignment.runId, length: 16, interval: assignment.interval, leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator, outcomes: { halted: "105", cycled: (rangeSize - 105n).toString(), pruned: "0", errors: "0" }, bestScore: "1",
    winners: Array.from({ length: 105 }, (_, index) => ({ id: (BigInt(assignment.interval.startId) + BigInt(index)).toString(), score: "1" })) };
  service.submit({ submissionId: "large-tie-report", assignment, result, contentHash: hashUnitResult(result, assignment) });
  service.ingestOne("large-tie-report");

  const evidenceResponse = await fetch(`${api.baseUrl}/api/runs/${run.runId}?evidenceLimit=1`, { headers: { Cookie: guest.cookie } });
  const evidence = await evidenceResponse.json() as { evidence: { items: Array<Record<string, unknown>> } };
  assert.deepEqual(evidence.evidence.items, [{ submissionId: "large-tie-report", intervalReported: true,
    assurance: "unselected", winnerCount: 105 }]);
  const firstResponse = await fetch(`${api.baseUrl}/api/runs/${run.runId}/evidence/large-tie-report/winners?limit=100`,
    { headers: { Cookie: guest.cookie } });
  const first = await firstResponse.json() as { items: Array<{ candidateId: string }>; nextCursor: string | null };
  assert.equal(first.items.length, 100);
  assert.ok(first.nextCursor);
  const secondResponse = await fetch(`${api.baseUrl}/api/runs/${run.runId}/evidence/large-tie-report/winners?limit=100&cursor=${encodeURIComponent(first.nextCursor!)}`,
    { headers: { Cookie: guest.cookie } });
  const second = await secondResponse.json() as { items: Array<{ candidateId: string }>; nextCursor: string | null };
  assert.deepEqual(second.items.map(row => row.candidateId), Array.from({ length: 5 }, (_, index) =>
    (BigInt(assignment.interval.startId) + 100n + BigInt(index)).toString()));
  assert.equal(second.nextCursor, null);
});

async function post(baseUrl: string, path: string, body: unknown, cookie?: string, origin?: string, idempotencyKey?: string): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      Origin: origin ?? baseUrl,
    },
    body: JSON.stringify(body),
  });
}

async function newGuest(baseUrl: string): Promise<{ cookie: string; token: string }> {
  const response = await post(baseUrl, "/api/guest-session", {});
  assert.equal(response.status, 201);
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
    protocolVersion: 1,
    kind: "unit-result",
    jobId: assignment.jobId,
    campaignId: assignment.campaignId,
    runId: assignment.runId,
    length: assignment.length,
    interval: assignment.interval,
    leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator,
    outcomes: { halted: "0", cycled: width.toString(), pruned: "0", errors: "0" },
    bestScore: null,
    winners: [],
  };
}

function expandAssignment(wire: AssignedInterval | AssignedPrefix): AssignedInterval {
  if ("interval" in wire) return wire;
  const startId = BigInt(`0x${wire.prefix}`) * CANDIDATE_RANGE_SIZE;
  const { prefix: _prefix, ...identity } = wire;
  return { ...identity, kind: "assigned-interval", length: 16,
    interval: { startId: startId.toString(), endId: (startId + CANDIDATE_RANGE_SIZE).toString() } };
}

test("guest can create an inert run, receive a clamped lease, submit, and read pending status", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service);
  const guest = await newGuest(api.baseUrl);
  const created = await post(api.baseUrl, "/api/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() }, guest.cookie);
  assert.equal(created.status, 201);
  const { run } = await created.json() as { run: { runId: string; state: string; allocatedCandidates: string } };
  assert.equal(run.state, "created");
  assert.equal(run.allocatedCandidates, "0");

  const leaseResponse = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, {
    requestedRanges: 1,
  }, guest.cookie, undefined, "lease-stable-1");
  assert.equal(leaseResponse.status, 200, await leaseResponse.clone().text());
  assert.equal(leaseResponse.status, 200);
  const { assignments } = await leaseResponse.json() as { assignments: Array<AssignedInterval | AssignedPrefix> };
  const assignment = assignments[0] && expandAssignment(assignments[0]);
  assert.ok(assignment);
  assert.equal(BigInt(assignment.interval.endId) - BigInt(assignment.interval.startId), CANDIDATE_RANGE_SIZE);
  assert.equal(Date.parse(assignment.lease.expiresAt) - h.now.value, 30_000);
  const duplicateLease = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, {
    requestedRanges: 1,
  }, guest.cookie, undefined, "lease-stable-1");
  const duplicate = (await duplicateLease.json() as { assignments: Array<AssignedInterval | AssignedPrefix> }).assignments[0];
  assert.ok(duplicate);
  assert.deepEqual(expandAssignment(duplicate), assignment);

  const result = cycleReport(assignment);
  const submitted = await post(api.baseUrl, `/api/runs/${run.runId}/results`, {
    submissionId: "http-submission-1", assignment, result, contentHash: hashUnitResult(result, assignment),
  }, guest.cookie);
  assert.equal(submitted.status, 202);
  const { receipt } = await submitted.json() as { receipt: { state: string; validation: string } };
  assert.equal(receipt.state, "received");
  assert.equal(receipt.validation, "pending");
  assert.equal(service.pendingOutbox().length, 1);
  assert.match(submitted.headers.get("cache-control") ?? "", /no-store/);

  const statusResponse = await fetch(`${api.baseUrl}/api/runs/${run.runId}`, { headers: { Cookie: guest.cookie } });
  assert.equal(statusResponse.status, 200);
  const status = await statusResponse.json() as { run: { state: string }; receipts: { items: Array<{ submissionId: string; validation: string }>; nextCursor: string | null } };
  assert.equal(status.run.state, "completed");
  assert.deepEqual(status.receipts.items.map(item => [item.submissionId, item.validation]), [["http-submission-1", "pending"]]);
});

test("missing cookies and foreign run owners cannot read or write run state", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service);
  const owner = await newGuest(api.baseUrl);
  const stranger = await newGuest(api.baseUrl);
  const created = await post(api.baseUrl, "/api/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() }, owner.cookie);
  const { run } = await created.json() as { run: { runId: string } };

  assert.equal((await post(api.baseUrl, "/api/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() })).status, 401);
  assert.equal((await fetch(`${api.baseUrl}/api/runs/${run.runId}`)).status, 401);
  assert.equal((await fetch(`${api.baseUrl}/api/runs/${run.runId}`, { headers: { Cookie: stranger.cookie } })).status, 404);
  assert.equal((await fetch(`${api.baseUrl}/api/runs/${run.runId}/evidence/hidden/winners`, { headers: { Cookie: stranger.cookie } })).status, 404);
  assert.equal((await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, stranger.cookie, undefined, "foreign")).status, 404);
  assert.equal((await post(api.baseUrl, `/api/runs/${run.runId}/results`, {}, stranger.cookie)).status, 404);
  assert.equal((await post(api.baseUrl, "/api/runs", {
    campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString(), guestId: "owner-controlled-id",
  }, stranger.cookie)).status, 400);
});

test("same-origin enforcement and request body cap reject unsafe writes", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service, { maxRequestBytes: 256 });
  const wrongOrigin = await post(api.baseUrl, "/api/guest-session", {}, undefined, "http://attacker.example");
  assert.equal(wrongOrigin.status, 403);
  const large = await post(api.baseUrl, "/api/guest-session", { padding: "x".repeat(512) });
  assert.equal(large.status, 413);
  assert.match(large.headers.get("cache-control") ?? "", /no-store/);
});

test("server-issued guest cookie resolves after server and database reopen", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const firstApi = await h.makeApi(service);
  const guest = await newGuest(firstApi.baseUrl);
  const created = await post(firstApi.baseUrl, "/api/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() }, guest.cookie);
  const { run } = await created.json() as { run: { runId: string } };
  const tokenHash = createHash("sha256").update(guest.token).digest("hex");
  assert.ok(service.guestForTokenHash(tokenHash));
  await firstApi.close();
  service.close();

  const reopenedService = h.makeService();
  assert.ok(reopenedService.guestForTokenHash(tokenHash));
  const reopenedApi = await h.makeApi(reopenedService);
  const status = await fetch(`${reopenedApi.baseUrl}/api/runs/${run.runId}`, { headers: { Cookie: guest.cookie } });
  assert.equal(status.status, 200);
  assert.match(status.headers.get("cache-control") ?? "", /no-store/);
});

test("result acknowledgement is backed by durable receipt and ingestion outbox", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service);
  const guest = await newGuest(api.baseUrl);
  const created = await post(api.baseUrl, "/api/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() }, guest.cookie);
  const { run } = await created.json() as { run: { runId: string } };
  const lease = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "durable-lease");
  const { assignments } = await lease.json() as { assignments: Array<AssignedInterval | AssignedPrefix> };
  const assignment = expandAssignment(assignments[0]!);
  const result = cycleReport(assignment);
  const response = await post(api.baseUrl, `/api/runs/${run.runId}/results`, {
    submissionId: "durable-http-result", assignment, result, contentHash: hashUnitResult(result, assignment),
  }, guest.cookie);
  assert.equal(response.status, 202);
  assert.equal(service.getReceipt("durable-http-result")?.validation, "pending");
  assert.deepEqual(service.pendingOutbox().map(item => item.kind), ["ingest-submission"]);
  await api.close();
  service.close();

  const reopened = h.makeService();
  const reopenedApi = await h.makeApi(reopened);
  const status = await fetch(`${reopenedApi.baseUrl}/api/runs/${run.runId}`, { headers: { Cookie: guest.cookie } });
  assert.equal(status.status, 200);
  const statusBody = await status.json() as { receipts: { items: Array<{ submissionId: string; validation: string }>; nextCursor: string | null } };
  assert.deepEqual(statusBody.receipts.items.map(item => [item.submissionId, item.validation]), [["durable-http-result", "pending"]]);
  assert.deepEqual(reopened.pendingOutbox().map(item => item.kind), ["ingest-submission"]);
});

test("browser and shared canonical result bytes have exact parity", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service);
  const guest = await newGuest(api.baseUrl);
  const created = await post(api.baseUrl, "/api/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() }, guest.cookie);
  const { run } = await created.json() as { run: { runId: string } };
  const lease = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "canonical-parity");
  const { assignments } = await lease.json() as { assignments: Array<AssignedInterval | AssignedPrefix> };
  const assignment = expandAssignment(assignments[0]!);
  const result = cycleReport(assignment);
  assert.equal(browserCanonicalBytes(result), canonicalUnitResultBytes({ ...result, validation: {
    report: "reported", winnerReplay: "pending", assurance: "unselected",
  } }));
  await api.close();
});

test("run pause, resume, stop and expiry expose distinct lease outcomes and outstanding work", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service);
  const guest = await newGuest(api.baseUrl);
  const created = await post(api.baseUrl, "/api/runs", { campaignId: "campaign-1", candidateAllowance: (CANDIDATE_RANGE_SIZE * 4n).toString() }, guest.cookie);
  const { run } = await created.json() as { run: { runId: string } };
  const lease = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "before-pause");
  const { assignments } = await lease.json() as { assignments: Array<AssignedInterval | AssignedPrefix> };
  const assignment = expandAssignment(assignments[0]!);
  assert.equal((await post(api.baseUrl, `/api/runs/${run.runId}/pause`, {}, guest.cookie)).status, 200);
  const pausedLease = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "paused-request");
  assert.deepEqual(await pausedLease.json(), { status: "paused" });
  assert.equal((await post(api.baseUrl, `/api/runs/${run.runId}/resume`, {}, guest.cookie)).status, 200);
  const status = await fetch(`${api.baseUrl}/api/runs/${run.runId}`, { headers: { Cookie: guest.cookie } });
  const body = await status.json() as { run: { state: string }; outstandingLeases: Array<{ jobId: string }> };
  assert.equal(body.run.state, "active");
  assert.deepEqual(body.outstandingLeases.map(item => item.jobId), [assignment.jobId]);
  assert.equal((await post(api.baseUrl, `/api/runs/${run.runId}/stop`, {}, guest.cookie)).status, 200);
  const afterStop = await post(api.baseUrl, `/api/runs/${run.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "stopped-request");
  assert.deepEqual(await afterStop.json(), { status: "stopped" });
  const stoppedStatus = await fetch(`${api.baseUrl}/api/runs/${run.runId}`, { headers: { Cookie: guest.cookie } });
  const stopped = await stoppedStatus.json() as { run: { state: string; allocatedCandidates: string }; outstandingLeases: unknown[] };
  assert.equal(stopped.run.state, "stopped");
  assert.equal(stopped.run.allocatedCandidates, "0");
  assert.deepEqual(stopped.outstandingLeases, []);

  const timed = await post(api.baseUrl, "/api/runs", {
    campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString(), stopCondition: { kind: "deadline", deadlineAt: new Date(h.now.value + 1_000).toISOString() },
  }, guest.cookie);
  const { run: timedRun } = await timed.json() as { run: { runId: string } };
  h.now.value += 1_000;
  const expiredStatus = await fetch(`${api.baseUrl}/api/runs/${timedRun.runId}`, { headers: { Cookie: guest.cookie } });
  assert.equal((await expiredStatus.json() as { run: { state: string } }).run.state, "expired");
  const expiredLease = await post(api.baseUrl, `/api/runs/${timedRun.runId}/lease`, { requestedRanges: 1 }, guest.cookie, undefined, "after-deadline");
  assert.deepEqual(await expiredLease.json(), { status: "expired" });
});

test("server caps new reservations and renews a current lease without invalidating its original assignment", async context => {
  const h = await harness(context);
  const service = h.makeService();
  installCampaign(service);
  const api = await h.makeApi(service, { maxOutstandingUnitsPerRun: 1, maxOutstandingCandidatesPerRun: CANDIDATE_RANGE_SIZE.toString() });
  const apiConfig = await (await fetch(`${api.baseUrl}/api/config`)).json() as
    { leaseDurationMs: number; leaseRenewalIntervalMs: number; maxOutstandingUnits: number; maxOutstandingCandidates: string };
  assert.deepEqual(apiConfig, { leaseDurationMs: 30_000, leaseRenewalIntervalMs: 10_000,
    maxOutstandingUnits: 1, maxOutstandingCandidates: CANDIDATE_RANGE_SIZE.toString() });
  const guest = await newGuest(api.baseUrl);
  const run = await (await post(api.baseUrl, "/api/runs", { campaignId: "campaign-1", candidateAllowance: (CANDIDATE_RANGE_SIZE * 2n).toString() }, guest.cookie)).json() as { run: { runId: string } };
  const request = { requestedRanges: 1 };
  const firstResponse = await post(api.baseUrl, `/api/runs/${run.run.runId}/lease`, request, guest.cookie, undefined, "one-reservation");
  const firstWire = await firstResponse.json() as { status: string; assignments: Array<AssignedInterval | AssignedPrefix> };
  const first = { ...firstWire, assignment: expandAssignment(firstWire.assignments[0]!) };
  assert.equal(first.status, "leased");
  assert.equal(BigInt(first.assignment.interval.endId) - BigInt(first.assignment.interval.startId), CANDIDATE_RANGE_SIZE);
  const repeated = await post(api.baseUrl, `/api/runs/${run.run.runId}/lease`, request, guest.cookie, undefined, "one-reservation");
  assert.deepEqual(await repeated.json(), firstWire);
  const capped = await post(api.baseUrl, `/api/runs/${run.run.runId}/lease`,
    { requestedRanges: 1 }, guest.cookie, undefined, "blocked-reservation");
  assert.deepEqual(await capped.json(), { status: "waiting", reason: "reservation-limit" });
  const held = await (await fetch(`${api.baseUrl}/api/runs/${run.run.runId}`, { headers: { Cookie: guest.cookie } })).json() as
    { outstandingUnits: number; outstandingCandidates: string };
  assert.deepEqual({ outstandingUnits: held.outstandingUnits, outstandingCandidates: held.outstandingCandidates },
    { outstandingUnits: 1, outstandingCandidates: CANDIDATE_RANGE_SIZE.toString() });

  h.now.value += 500;
  const renewalRequest = { requestId: "renew-once", assignment: first.assignment };
  const renewedResponse = await post(api.baseUrl, `/api/runs/${run.run.runId}/renew`, renewalRequest, guest.cookie);
  const renewedWire = await renewedResponse.json() as { status: string; assignment: AssignedInterval | AssignedPrefix };
  const renewed = { ...renewedWire, assignment: expandAssignment(renewedWire.assignment) };
  assert.equal(renewed.status, "renewed");
  assert.ok(Date.parse(renewed.assignment.lease.expiresAt) > Date.parse(first.assignment.lease.expiresAt));
  assert.deepEqual(await (await post(api.baseUrl, `/api/runs/${run.run.runId}/renew`, renewalRequest, guest.cookie)).json(), renewedWire);

  const receiptResponse = await post(api.baseUrl, `/api/runs/${run.run.runId}/results`, {
    submissionId: "renewal-original-assignment", assignment: first.assignment,
    result: cycleReport(first.assignment), contentHash: hashUnitResult(cycleReport(first.assignment), first.assignment),
  }, guest.cookie);
  assert.equal(receiptResponse.status, 202, "the current server expiry governs the original identity snapshot");
  const afterSubmit = await (await fetch(`${api.baseUrl}/api/runs/${run.run.runId}`, { headers: { Cookie: guest.cookie } })).json() as
    { outstandingUnits: number; outstandingCandidates: string };
  assert.deepEqual({ outstandingUnits: afterSubmit.outstandingUnits, outstandingCandidates: afterSubmit.outstandingCandidates },
    { outstandingUnits: 0, outstandingCandidates: "0" });
  assert.deepEqual(await (await post(api.baseUrl, `/api/runs/${run.run.runId}/renew`, renewalRequest, guest.cookie)).json(), renewedWire,
    "a committed renewal outcome remains replayable after submission");
  assert.equal((await (await post(api.baseUrl, `/api/runs/${run.run.runId}/renew`,
    { ...renewalRequest, requestId: "new-renewal-after-submit" }, guest.cookie)).json() as { status: string }).status, "stale");

  const nextRun = await (await post(api.baseUrl, "/api/runs", { campaignId: "campaign-1", candidateAllowance: (CANDIDATE_RANGE_SIZE * 2n).toString() }, guest.cookie)).json() as { run: { runId: string } };
  const shortLease = await (await post(api.baseUrl, `/api/runs/${nextRun.run.runId}/lease`,
    { requestedRanges: 1 }, guest.cookie, undefined, "short")).json() as { status: string; assignments: Array<AssignedInterval | AssignedPrefix> };
  const shortAssignment = expandAssignment(shortLease.assignments[0]!);
  assert.equal(shortLease.status, "leased");
  h.now.value += 30_001;
  assert.equal((await (await post(api.baseUrl, `/api/runs/${nextRun.run.runId}/renew`,
    { requestId: "expired-renewal", assignment: shortAssignment }, guest.cookie)).json() as { status: string }).status, "stale");
  const replacement = await (await post(api.baseUrl, `/api/runs/${nextRun.run.runId}/lease`,
    { requestedRanges: 1 }, guest.cookie, undefined, "replacement")).json() as { status: string; assignments: Array<AssignedInterval | AssignedPrefix> };
  const replacementAssignment = expandAssignment(replacement.assignments[0]!);
  assert.equal(replacement.status, "leased");
  assert.ok(BigInt(replacementAssignment.lease.generation) > BigInt(shortAssignment.lease.generation));
  assert.equal((await (await post(api.baseUrl, `/api/runs/${nextRun.run.runId}/renew`,
    { requestId: "stale-renewal", assignment: shortAssignment }, guest.cookie)).json() as { status: string }).status, "stale");
});

test("local OAuth routes bind the initiating guest and require its account for campaign APIs", async context => {
  const directory = await mkdtemp(join(tmpdir(), "proposal18-oauth-http-"));
  const databasePath = join(directory, "oauth.sqlite");
  const service = new LocalDomainService(databasePath, { idFactory: (() => { let id = 0; return () => `oauth-id-${++id}`; })() });
  const accountStore = new SqliteAccountStore(databasePath);
  const accounts = new AccountService(accountStore);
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
        return new Response(JSON.stringify({ id: 987654, login: "mutable-name", email: "ignored@example.test" }), { status: 200,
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
  const runResponse = await post(baseUrl, "/api/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() }, guest.cookie);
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
  const completed = await fetch(callback, { redirect: "manual", headers: { Cookie: guest.cookie } });
  assert.equal(completed.status, 303);
  assert.equal(completed.headers.get("location"), "/");
  const accountCookie = completed.headers.get("set-cookie")!;
  assert.match(accountCookie, /^p18_account=a{43};/);
  assert.match(accountCookie, /HttpOnly/); assert.match(accountCookie, /Secure/); assert.match(accountCookie, /SameSite=Lax/);
  const accountToken = accountCookie.split(";", 1)[0]!.slice("p18_account=".length);
  assert.equal(await accountStore.accountForGuest(guestId), await accounts.accountForSession(accountSessionTokenHash(accountToken)));

  const authorizedRun = await post(baseUrl, "/api/runs", { campaignId: "campaign-1", candidateAllowance: CANDIDATE_RANGE_SIZE.toString() },
    `${guest.cookie}; p18_account=${accountToken}`);
  assert.equal(authorizedRun.status, 201, `${await authorizedRun.clone().text()}\na signed-in account can use the guest identity linked during OAuth`);
  const runId = (await authorizedRun.json() as { run: { runId: string } }).run.runId;
  assert.equal(service.getRun(runId)?.guestId, guestId, "OAuth account membership retains the run's guest ownership");

  const session = await fetch(`${baseUrl}/api/account/session`, { headers: { Cookie: `p18_account=${accountToken}` } });
  assert.equal(session.status, 200);
  const sessionBody = await session.json() as { authenticated: boolean; robohashId: string };
  assert.equal(sessionBody.authenticated, true);
  assert.match(sessionBody.robohashId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  const logout = await post(baseUrl, "/api/account/logout", {}, `p18_account=${accountToken}`);
  assert.equal(logout.status, 204); assert.match(logout.headers.get("set-cookie")!, /Max-Age=0/);
  const revoked = await fetch(`${baseUrl}/api/account/session`, { headers: { Cookie: `p18_account=${accountToken}` } });
  assert.equal(revoked.status, 401); assert.deepEqual(await revoked.json(), { authenticated: false });
  const replay = await fetch(callback, { redirect: "manual", headers: { Cookie: guest.cookie } });
  assert.equal(replay.status, 400);
});
