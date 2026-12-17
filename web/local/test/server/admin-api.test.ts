import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AccountService } from "../../../../shared/account.ts";
import { accountSessionTokenHash } from "../../../../shared/account-login.ts";
import { CANDIDATE_RANGE_SIZE, DOMAIN_PROTOCOL_VERSION, effectiveProgramLength } from "../../../../shared/domain.ts";
import RunsProtobuf from "../../../../shared/generated/proto/longest_string/v1/runs_pb.js";
import { hashUnitResult, LocalDomainService } from "../../src/server/local-service.ts";
import { SqliteAccountStore } from "../../src/auth/account-store.ts";
import { createLocalApiServer, listenLocalApi } from "../../src/server/http-api.ts";

test("admin API authenticates administrators, checks capabilities, and audits versioned changes", async t => {
  const fixture = await setup();
  t.after(fixture.close);
  const { baseUrl, accounts, store, cookies } = fixture;
  const anon = await fetch(`${baseUrl}/api/admin/overview`);
  assert.equal(anon.status, 401);
  assert.equal((await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: cookies.regular } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: cookies.limited } })).status, 200,
    "administrator role can view the overview without account management capabilities");
  assert.equal((await fetch(`${baseUrl}/api/admin/accounts`, { headers: { Cookie: cookies.limited } })).status, 403);

  const patch = (body: unknown) => fetch(`${baseUrl}/api/admin/accounts/target`, { method: "PATCH",
    headers: { Cookie: cookies.admin, Origin: baseUrl, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const noCapability = await patch({ capabilities: ["campaign.reset"], reason: "delegate capability", expectedVersion: 1 });
  assert.equal(noCapability.status, 403, "an administrator cannot delegate a capability they do not hold");
  const delegated = await patch({ capabilities: ["campaign.block_candidates"], reason: "delegate candidate blocking", expectedVersion: 1 });
  assert.equal(delegated.status, 200, await delegated.clone().text());
  assert.deepEqual((await delegated.json() as { capabilities: string[] }).capabilities, ["campaign.block_candidates"]);

  const stale = await patch({ trustStatus: "trusted", reason: "reviewed identity", expectedVersion: 1 });
  assert.equal(stale.status, 409, "the previous update advanced the authorization version");
  const authorizedChange = await patch({ trustStatus: "trusted", reason: "reviewed identity", expectedVersion: 2 });
  assert.equal(authorizedChange.status, 200, await authorizedChange.clone().text());
  const updated = await authorizedChange.json() as { trustStatus: string; trustReason: string; trustChangedByAccountId: string; authorizationVersion: number };
  assert.deepEqual({ trustStatus: updated.trustStatus, trustReason: updated.trustReason,
    trustChangedByAccountId: updated.trustChangedByAccountId, authorizationVersion: updated.authorizationVersion },
  { trustStatus: "trusted", trustReason: "reviewed identity", trustChangedByAccountId: "admin", authorizationVersion: 3 });
  const audit = await store.auditHistory({ targetAccountId: "target" });
  assert.equal(audit.length, 2);
  assert.equal(audit.find(event => event.action === "trust.changed")?.reason, "reviewed identity");
  assert.equal(audit.find(event => event.action === "capabilities.changed")?.reason, "delegate candidate blocking");
  assert.equal((await accounts.authorizationForAccount("target")).authorizationVersion, 3);
});

test("campaign dispatch state is persisted and reflected in the administrator overview", async t => {
  const fixture = await setup();
  t.after(fixture.close);
  const { baseUrl, cookies } = fixture;
  const dispatch = await fetch(`${baseUrl}/api/admin/campaigns/campaign-1/dispatch`, { method: "POST",
    headers: { Cookie: cookies.admin, Origin: baseUrl, "Content-Type": "application/json" },
    body: JSON.stringify({ paused: true, reason: "maintenance window" }) });
  assert.equal(dispatch.status, 200, await dispatch.clone().text());
  assert.equal((await dispatch.json() as { paused: boolean }).paused, true);

  const overview = await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: cookies.admin } });
  assert.equal(overview.status, 200);
  const campaign = (await overview.json() as { campaigns: Array<{ status: string; dispatchPaused: boolean; dispatchReason: string }> }).campaigns[0]!;
  assert.equal(campaign.status, "paused");
  assert.equal(campaign.dispatchPaused, true);
  assert.equal(campaign.dispatchReason, "maintenance window");
  assert.equal(campaign.activeLeases, 0);
  assert.equal(campaign.activeLeasesStatus, "available");
  assert.equal(campaign.pendingIngestion, 0);
  assert.equal(campaign.pendingIngestionStatus, "available");
});

test("campaign administrators can tune bounded ready-range inventory", async t => {
  const fixture = await setup();
  t.after(fixture.close);
  const { baseUrl, cookies, domain } = fixture;
  const headers = { Cookie: cookies.admin, Origin: baseUrl, "Content-Type": "application/json" };
  const invalid = await fetch(`${baseUrl}/api/admin/campaigns/campaign-1/ready-range-target`, { method: "POST", headers,
    body: JSON.stringify({ target: 9, expectedVersion: 1, reason: "test target bounds" }) });
  assert.equal(invalid.status, 400);
  const updated = await fetch(`${baseUrl}/api/admin/campaigns/campaign-1/ready-range-target`, { method: "POST", headers,
    body: JSON.stringify({ target: 27, expectedVersion: 1, reason: "increase screening buffer" }) });
  assert.equal(updated.status, 200, await updated.clone().text());
  assert.equal((await updated.json() as { target: number }).target, 27);
  assert.equal(domain.readyRangeInventory("campaign-1").target, 27);
  const stale = await fetch(`${baseUrl}/api/admin/campaigns/campaign-1/ready-range-target`, { method: "POST", headers,
    body: JSON.stringify({ target: 28, expectedVersion: 1, reason: "stale edit conflict" }) });
  assert.equal(stale.status, 409, "version checks prevent overwriting another administrator's edit");
  const events = domain.generalizedCoveragePage("campaign-1");
  assert.deepEqual(events.items, []);
  const overview = await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: cookies.admin } });
  const campaign = (await overview.json() as { campaigns: Array<{ readyInventory: { target: number; readyRanges: string; deficit: string;
    inventoryStatus: string; targetVersion: number; screening: { status: string } } }> }).campaigns[0]!;
  assert.deepEqual({ target: campaign.readyInventory.target, ready: campaign.readyInventory.readyRanges, deficit: campaign.readyInventory.deficit,
    state: campaign.readyInventory.inventoryStatus, version: campaign.readyInventory.targetVersion, status: campaign.readyInventory.screening.status },
  { target: 27, ready: "0", deficit: "27", state: "filling", version: 2, status: "starting" });
});

test("administrator overview reports campaign-scoped persisted lease and ingestion metrics", async t => {
  const fixture = await setup();
  t.after(fixture.close);
  const { baseUrl, domain, cookies } = fixture;
  const leased = domain.lease({ accountId: "regular", campaignId: "campaign-1", requestId: "metrics-lease",
    requestedCandidates: CANDIDATE_RANGE_SIZE.toString(), leaseDurationMs: 60_000 });
  assert.ok(leased);
  const submitted = domain.lease({ accountId: "regular", campaignId: "campaign-1", requestId: "metrics-lease-2",
    requestedCandidates: CANDIDATE_RANGE_SIZE.toString(), leaseDurationMs: 60_000 });
  assert.ok(submitted);
  const result = { protocolVersion: DOMAIN_PROTOCOL_VERSION, kind: "unit-result", jobId: submitted.jobId, campaignId: submitted.campaignId,
    leaseGeneration: submitted.lease.generation,
    evaluator: submitted.evaluator, outcomes: { halted: "0", cycled: CANDIDATE_RANGE_SIZE.toString(), pruned: "0", errors: "0" },
    winnersByLength: {} };
  domain.submit({ submissionId: "metrics-submission", assignment: submitted, result, contentHash: hashUnitResult(result, submitted) });

  const overview = await fetch(`${baseUrl}/api/admin/overview`, { headers: { Cookie: cookies.admin } });
  assert.equal(overview.status, 200);
  const campaign = (await overview.json() as { campaigns: Array<Record<string, unknown>> }).campaigns[0]!;
  assert.equal(campaign.activeLeases, 1);
  assert.equal(campaign.expiredLeases, 0);
  assert.equal(campaign.pendingIngestion, 1);
  assert.deepEqual(campaign.pendingValidation, { queued: 0, running: 0, total: 0, oldestCreatedAt: null });
  assert.equal(typeof campaign.operationalObservedAt, "string");
  assert.equal(campaign.generation, null);
  assert.equal(campaign.generationStatus, "unavailable");
  assert.equal(campaign.activeLeasesStatus, "available");
  assert.equal(campaign.pendingReviews, null);
  assert.equal(campaign.pendingReviewsStatus, "unknown");
  assert.deepEqual(campaign.serviceHealth, { api: "available", allocator: "unknown", replay: "unknown", operationalReadModel: "available" });
});

test("pending validation metrics follow replay claims back to their source campaign", async t => {
  const fixture = await setup();
  t.after(fixture.close);
  const { domain } = fixture;
  domain.createCampaign({ campaignId: "campaign-2", length: 16, evaluator: { semanticsRevision: "machine-1", buildId: "build-1" } });
  const assignment = domain.lease({ accountId: "regular", campaignId: "campaign-2", requestId: "validation-lease",
    requestedCandidates: CANDIDATE_RANGE_SIZE.toString(), leaseDurationMs: 60_000 });
  assert.ok(assignment);
  const result = { protocolVersion: DOMAIN_PROTOCOL_VERSION, kind: "unit-result", jobId: assignment.jobId, campaignId: assignment.campaignId,
    leaseGeneration: assignment.lease.generation,
    evaluator: assignment.evaluator, outcomes: { halted: CANDIDATE_RANGE_SIZE.toString(), cycled: "0", pruned: "0", errors: "0" },
    winnersByLength: { [String(effectiveProgramLength(BigInt(assignment.interval.startId), assignment.length))]:
      { bestScore: "1", winners: [{ id: assignment.interval.startId }] } } };
  domain.submit({ submissionId: "validation-submission", assignment, result, contentHash: hashUnitResult(result, assignment) });
  domain.ingestOne("validation-submission");

  const campaign1 = domain.campaignOperationalSummary("campaign-1");
  const campaign2 = domain.campaignOperationalSummary("campaign-2");
  assert.deepEqual(campaign1.pendingValidation, { queued: 0, running: 0, total: 0, oldestCreatedAt: null });
  assert.deepEqual({ queued: campaign2.pendingValidation.queued, running: campaign2.pendingValidation.running,
    total: campaign2.pendingValidation.total }, { queued: 1, running: 0, total: 1 });
  assert.equal(typeof campaign2.pendingValidation.oldestCreatedAt, "string");
});

test("administrator overview distinguishes unavailable operational metrics from zero", async t => {
  const fixture = await setup();
  t.after(fixture.close);
  Object.defineProperty(fixture.domain, "campaignOperationalSummary", { value: undefined });
  const response = await fetch(`${fixture.baseUrl}/api/admin/overview`, { headers: { Cookie: fixture.cookies.admin } });
  assert.equal(response.status, 200);
  const campaign = (await response.json() as { campaigns: Array<Record<string, unknown>> }).campaigns[0]!;
  assert.equal(campaign.activeLeases, null);
  assert.equal(campaign.activeLeasesStatus, "unavailable");
  assert.equal(campaign.pendingIngestion, null);
  assert.equal(campaign.pendingIngestionStatus, "unavailable");
  assert.equal(campaign.operationalObservedAt, null);
  assert.deepEqual(campaign.serviceHealth, { api: "available", allocator: "unknown", replay: "unknown", operationalReadModel: "unavailable" });
});

test("validation readers can inspect persisted run data without owning the run", async t => {
  const fixture = await setup();
  t.after(fixture.close);
  const { baseUrl, domain, cookies } = fixture;
  // The local campaign service is run-free. Stub the persisted run read port
  // with an account-owned record to exercise the administrator route contract.
  installRunValidationReadFixture(domain, { runId: "another-users-run", accountId: "regular", campaignId: "campaign-1" });

  const response = await fetch(`${baseUrl}/api/admin/runs/another-users-run/validation?limit=1&receiptLimit=2&evidenceLimit=3`, {
    headers: { Cookie: cookies.admin },
  });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as { run: { runId: string; accountId: string }; outstandingLeases: unknown[];
    receipts: { items: unknown[]; nextCursor: string | null }; evidence: { items: unknown[]; nextCursor: string | null };
    pendingIngestionCount: number };
  assert.equal(body.run.runId, "another-users-run");
  assert.equal(body.run.accountId, "regular");
  assert.deepEqual(body.outstandingLeases, []);
  assert.deepEqual(body.receipts, { items: [], nextCursor: null });
  assert.deepEqual(body.evidence, { items: [], nextCursor: null });
  assert.equal(body.pendingIngestionCount, 0);
});

test("validation reads require the validation capability and validate bounded page limits", async t => {
  const fixture = await setup();
  t.after(fixture.close);
  const { baseUrl, domain, cookies } = fixture;
  installRunValidationReadFixture(domain, { runId: "validation-run", accountId: "regular", campaignId: "campaign-1" });
  const endpoint = `${baseUrl}/api/admin/runs/validation-run/validation`;

  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await fetch(endpoint, { headers: { Cookie: cookies.regular } })).status, 403);
  assert.equal((await fetch(endpoint, { headers: { Cookie: cookies.limited } })).status, 403);
  const invalidLimit = await fetch(`${endpoint}?receiptLimit=101`, { headers: { Cookie: cookies.admin } });
  assert.equal(invalidLimit.status, 400);
  assert.match((await invalidLimit.json() as { error: string }).error, /receiptLimit/);

  const missingRun = await fetch(`${baseUrl}/api/admin/runs/does-not-exist/validation`, { headers: { Cookie: cookies.admin } });
  assert.equal(missingRun.status, 404);
  assert.equal((await missingRun.json() as { error: string }).error, "run not found");
});

test("blocking candidate access preserves an existing account lease but prevents another lease", async t => {
  const fixture = await setup();
  t.after(fixture.close);
  const { baseUrl, store, cookies } = fixture;
  const leaseRequest = new RunsProtobuf.LeaseCandidateRangesRequest().setRequestId("first-lease").setRequestedRanges(1);
  const leaseResponse = await fetch(`${baseUrl}/api/v1/campaigns/campaign-1/leases`, { method: "POST", headers: { Cookie: cookies.regular, Origin: baseUrl,
    Accept: "application/protobuf", "Content-Type": "application/protobuf" }, body: leaseRequest.serializeBinary() });
  assert.equal(leaseResponse.status, 200);
  const leaseResult = RunsProtobuf.LeaseCandidateRangesResponse.deserializeBinary(new Uint8Array(await leaseResponse.arrayBuffer())).toObject();
  assert.equal(leaseResult.assignmentsList.length, 1);

  const authorization = await store.authorizationForAccount("regular");
  await store.setCandidateAccess({ actorAccountId: "admin", targetAccountId: "regular", reason: "pause new leasing", requestId: "block-user",
    expectedVersion: authorization.authorizationVersion, candidateAccess: "blocked" });
  const secondLeaseRequest = new RunsProtobuf.LeaseCandidateRangesRequest().setRequestId("second-lease").setRequestedRanges(1);
  const secondLease = await fetch(`${baseUrl}/api/v1/campaigns/campaign-1/leases`, { method: "POST", headers: { Cookie: cookies.regular, Origin: baseUrl,
    Accept: "application/protobuf", "Content-Type": "application/protobuf" }, body: secondLeaseRequest.serializeBinary() });
  assert.equal(secondLease.status, 403);
  const stillReadable = await fetch(`${baseUrl}/api/v1/campaigns/campaign-1`, { headers: { Cookie: cookies.regular, Accept: "application/protobuf" } });
  assert.equal(stillReadable.status, 200, "blocking future leases leaves the account campaign readable");
  const status = RunsProtobuf.ReadAccountCampaignResponse.deserializeBinary(new Uint8Array(await stillReadable.arrayBuffer())).toObject();
  assert.equal(status.outstandingLeasesList.length, 1, "the existing account lease remains outstanding");
});

test("candidate leases use current account trust and trusted primaries do not queue range replay", async t => {
  const fixture = await setup();
  t.after(fixture.close);
  const { baseUrl, accounts, domain, cookies } = fixture;
  const targetToken = "target-volunteer-session-token";
  await accounts.createSession(accountSessionTokenHash(targetToken), "target", 60 * 60 * 1000);
  const targetCookie = `p18_account=${targetToken}`;

  // Reproduce the stale mirror that previously made a trusted volunteer look
  // untrusted to candidate-range adjudication.
  domain.ensureAccount("target", false);
  const setTrust = async (trustStatus: "trusted" | "untrusted", expectedVersion: number) => {
    const response = await fetch(`${baseUrl}/api/admin/accounts/target`, { method: "PATCH",
      headers: { Cookie: cookies.admin, Origin: baseUrl, "Content-Type": "application/json" },
      body: JSON.stringify({ trustStatus, reason: `test ${trustStatus} lease policy`, expectedVersion }) });
    assert.equal(response.status, 200, await response.clone().text());
  };
  const lease = async (requestId: string) => {
    const request = new RunsProtobuf.LeaseCandidateRangesRequest().setRequestId(requestId).setRequestedRanges(1);
    const response = await fetch(`${baseUrl}/api/v1/campaigns/campaign-1/leases`, { method: "POST",
      headers: { Cookie: targetCookie, Origin: baseUrl, Accept: "application/protobuf", "Content-Type": "application/protobuf" },
      body: request.serializeBinary() });
    assert.equal(response.status, 200, await response.clone().text());
    const result = RunsProtobuf.LeaseCandidateRangesResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
    assert.equal(result.assignmentsList.length, 1);
    return domain.job(result.assignmentsList[0]!.jobId);
  };

  await setTrust("trusted", 1);
  const trustedPrimary = await lease("trusted-primary");
  assert.equal(domain.account("target").trusted, true, "the validation mirror follows account authorization");
  assert.equal(trustedPrimary.trusted, true, "the assignment freezes the authoritative trusted status");
  assert.deepEqual(domain.jobs(trustedPrimary.rangeId).map(job => job.role), ["primary"],
    "trusted primary receives no routine second range replay");
  domain.submitValidation(trustedPrimary.jobId, trustedPrimary.generation, "trusted-finding", true);
  assert.equal(domain.range(trustedPrimary.rangeId).state, "accepted");

  await setTrust("untrusted", 2);
  const untrustedPrimary = await lease("untrusted-primary");
  assert.equal(domain.account("target").trusted, false, "a later lease also observes trust revocation");
  assert.equal(untrustedPrimary.trusted, false);
  assert.deepEqual(domain.jobs(untrustedPrimary.rangeId).map(job => job.role), ["primary", "replay"],
    "untrusted primary still receives independent range verification");
  assert.equal(domain.jobs(untrustedPrimary.rangeId).find(job => job.role === "replay")?.state, "queued");
});

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "admin-api-"));
  const path = join(directory, "campaign.sqlite");
  let generatedId = 0;
  const domain = new LocalDomainService(path, { idFactory: () => `run-${++generatedId}` });
  const store = new SqliteAccountStore(path);
  const accounts = new AccountService(store, { idFactory: () => `unused-${++generatedId}` });
  for (const [accountId, subject] of [["regular", "regular-sub"], ["admin", "admin-sub"], ["limited", "limited-sub"], ["target", "target-sub"]]) {
    await store.createAccount({ provider: "google", issuer: "https://accounts.google.com", subject }, accountId);
    assert.equal(await store.ensureAuthorization(accountId, { role: "user" }).then(item => item.accountId), accountId);
  }
  const adminCapabilities = ["accounts.grant_admin", "accounts.manage_admin_capabilities", "accounts.set_trusted", "campaign.block_candidates", "campaign.manage", "validation.read"] as const;
  await store.ensureAuthorization("admin", { role: "administrator", capabilities: [...adminCapabilities] });
  await store.ensureAuthorization("limited", { role: "administrator" });
  domain.createCampaign({ campaignId: "campaign-1", length: 16, evaluator: { semanticsRevision: "machine-1", buildId: "build-1" } });
  const tokens = { regular: "regular-session-token", admin: "admin-session-token", limited: "limited-session-token" };
  for (const [accountId, token] of [["regular", tokens.regular], ["admin", tokens.admin], ["limited", tokens.limited]])
    await accounts.createSession(accountSessionTokenHash(token), accountId, 60 * 60 * 1000);
  const server = createLocalApiServer(domain, { accountAuth: { accounts, loginForOrigin: () => { throw new Error("unused"); } },
    campaigns: [{ campaignId: "campaign-1", length: 16 }], idFactory: () => `api-${++generatedId}`, tokenFactory: () => "g".repeat(43) });
  const address = await listenLocalApi(server);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { baseUrl, domain, store, accounts, cookies: Object.fromEntries(Object.entries(tokens).map(([key, token]) => [key, `p18_account=${token}`])) as Record<keyof typeof tokens, string>,
    close: async () => { await new Promise<void>(resolve => server.close(() => resolve())); store.close(); domain.close(); await rm(directory, { recursive: true, force: true }); } };
}

function installRunValidationReadFixture(domain: LocalDomainService, run: {runId:string;accountId:string;campaignId:string}): void {
  Object.assign(domain, {
    getRun: async (runId: string) => runId === run.runId ? run : undefined,
    runStatus: async () => ({ outstandingLeases: [] }),
    listRunReceipts: async () => ({ items: [], nextCursor: null }),
    listRunEvidence: async () => ({ items: [], nextCursor: null }),
    pendingIngestionCount: async () => 0,
  });
}
