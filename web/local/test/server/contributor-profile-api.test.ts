import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { ContributionService, type ContributionEvidence } from "../../../../shared/contribution.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";
import { SqliteContributionStore } from "../../src/stores/contribution-store.ts";
import { SqliteWinnerReadStore } from "../../src/stores/winner-read-store.ts";
import { createLocalApiServer, listenLocalApi } from "../../src/server/http-api.ts";
import Protobuf from "../../../../shared/generated/proto/longest_string/v1/transport_pb.js";

const NOW = Date.UTC(2027, 0, 13, 12);
const ID = { a: "00000000-0000-4000-8000-00000000000a", b: "00000000-0000-4000-8000-00000000000b" };
const PROTOBUF = { Accept: "application/protobuf" };

function evidence(eventId: string, accountId: string, amount = "10"): ContributionEvidence {
  return { eventId, creditUnitId: eventId, jobId: `job-${eventId}`, executionId: "exec", contributor: { kind: "account", accountId },
    category: "search", occurredAtMs: NOW - 86_400_000, assignedWeightVersion: "weight-v1", assignedAmount: amount,
    assurancePolicyVersion: "assurance-v2", assuranceEvidenceRefs: ["replay:proof"] };
}

async function setup(context: TestContext, options: { profileReadsPerMinute?: number; staticDirectory?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "profile-api-"));
  const path = join(directory, "db.sqlite");
  const service = new LocalDomainService(path, { clock: () => NOW });
  const db = new Database(path);
  db.exec("CREATE TABLE IF NOT EXISTS accounts (account_id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL, robohash_id TEXT NOT NULL UNIQUE)");
  for (const [account, robohashId] of Object.entries(ID)) db.prepare("INSERT INTO accounts(account_id,created_at_ms,robohash_id) VALUES (?,?,?)").run(account, 1, robohashId);
  db.close();
  const store = new SqliteContributionStore(path);
  const winners = new SqliteWinnerReadStore(path);
  const contributions = new ContributionService(store, { acceptedAssurancePolicyVersions: ["assurance-v2"] });
  const server = createLocalApiServer(service, {
    contributions, winnerReads: winners, profiles: store, campaigns: [], ...options,
    emailAuth: { handler: async () => new Response(null, { status: 404 }), accountForRequest: async headers =>
      headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith("p18_account="))?.slice("p18_account=".length) || undefined },
  });
  const address = await listenLocalApi(server);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  context.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close(); winners.close(); service.close();
    await rm(directory, { recursive: true, force: true });
  });
  const profile = (robohashId: string, viewer?: string) => fetch(`${baseUrl}/api/v1/contributors/${robohashId}/profile`,
    { headers: { ...PROTOBUF, ...(viewer ? { cookie: `p18_account=${viewer}` } : {}) } });
  const decode = async (response: Response) =>
    Protobuf.ContributorProfileResponse.deserializeBinary(new Uint8Array(await response.arrayBuffer())).toObject();
  return { baseUrl, store, contributions, profile, decode };
}

test("profile route serves public, unnamed, private and not-found profiles with noindex headers", async context => {
  const { store, contributions, profile, decode } = await setup(context);
  assert.equal((await profile(ID.a)).status, 503, "profiles wait for the first snapshot");
  await contributions.award(evidence("a1", "a", "30"), "la1");
  await contributions.award(evidence("b1", "b", "50"), "lb1");
  await contributions.setAlias("b", "Cobalt", true);
  await contributions.refreshSnapshot({ nowMs: NOW });

  const named = await profile(ID.b);
  assert.equal(named.status, 200);
  assert.equal(named.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.match(named.headers.get("cache-control") ?? "", /no-store/);
  const b = await decode(named);
  assert.equal(b.alias, "Cobalt");
  assert.equal(b.ranked, true);
  assert.equal(b.lifetimeRank, 1);
  assert.equal(b.rankedContributors, 2);
  assert.equal(b.lifetime?.total, "50");
  assert.equal(b.weeklyList.length, 26);
  assert.equal(b.isPrivate, false);

  const a = await decode(await profile(ID.a));
  assert.equal(a.alias, "", "an unnamed contributor has an empty alias");
  assert.equal(a.lifetimeRank, 2);

  store.setProfilePrivate("a", true, NOW);
  const hidden = await profile(ID.a);
  assert.equal(hidden.status, 200);
  assert.equal(hidden.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.deepEqual(await decode(hidden), { snapshotRefreshedAtMs: "0", robohashId: ID.a, alias: "", ownerViewOfPrivate: false,
    isPrivate: true, ranked: false, lifetimeRank: 0, rankedContributors: 0, lifetime: undefined, last30Days: undefined,
    ranges: undefined, firstActiveYearMonth: undefined, recency: 0, weeklyList: [], findsList: [], currentWinnerCount: 0 },
    "the private page carries only the avatar seed and the private marker");
  const asOther = await decode(await profile(ID.a, "b"));
  assert.equal(asOther.isPrivate, true, "another signed-in account sees the private page");
  const asOwner = await decode(await profile(ID.a, "a"));
  assert.equal(asOwner.isPrivate, false);
  assert.equal(asOwner.ownerViewOfPrivate, true);
  assert.equal(asOwner.lifetime?.total, "30");

  await contributions.suppressContributor({ kind: "account", accountId: "b" });
  const suppressedBytes = new Uint8Array(await (await profile(ID.b)).arrayBuffer());
  const privateBytes = new Uint8Array(await (await profile(ID.a)).arrayBuffer());
  const asObject = (bytes: Uint8Array) => { const value = Protobuf.ContributorProfileResponse.deserializeBinary(bytes).toObject(); return { ...value, robohashId: "" }; };
  assert.deepEqual(asObject(suppressedBytes), asObject(privateBytes), "a suppressed account shows exactly the same private page");

  assert.equal((await profile("00000000-0000-4000-8000-0000000000ff")).status, 404);
  assert.equal((await profile("not-a-uuid")).status, 400);
});

test("profile visibility can be set by the signed-in owner and is reported on the session", async context => {
  const { baseUrl, store, decode, profile, contributions } = await setup(context);
  await contributions.award(evidence("a1", "a"), "la1");
  await contributions.refreshSnapshot({ nowMs: NOW });
  const set = (makePrivate: boolean, cookie?: string) => fetch(`${baseUrl}/api/v1/account/profile-visibility`, { method: "POST",
    headers: { ...PROTOBUF, "Content-Type": "application/protobuf", Origin: baseUrl, ...(cookie ? { cookie } : {}) },
    body: new Protobuf.SetProfileVisibilityRequest().setMakePrivate(makePrivate).serializeBinary() });
  assert.equal((await set(true)).status, 401);
  const changed = await set(true, "p18_account=a");
  assert.equal(changed.status, 200);
  assert.equal(Protobuf.SetProfileVisibilityResponse.deserializeBinary(new Uint8Array(await changed.arrayBuffer())).getProfilePrivate(), true);
  assert.equal(store.readProfilePrivate("a"), true);
  assert.equal((await decode(await profile(ID.a))).isPrivate, true);
  const session = await fetch(`${baseUrl}/api/v1/account/session`, { headers: { ...PROTOBUF, cookie: "p18_account=a" } });
  assert.equal(Protobuf.AccountSessionResponse.deserializeBinary(new Uint8Array(await session.arrayBuffer())).getProfilePrivate(), true);
  const crossOrigin = await fetch(`${baseUrl}/api/v1/account/profile-visibility`, { method: "POST",
    headers: { ...PROTOBUF, "Content-Type": "application/protobuf", Origin: "https://example.test", cookie: "p18_account=a" },
    body: new Protobuf.SetProfileVisibilityRequest().setMakePrivate(false).serializeBinary() });
  assert.equal(crossOrigin.status, 403, "writes stay same-origin");
  await set(false, "p18_account=a");
  assert.equal((await decode(await profile(ID.a))).isPrivate, false);
});

test("unauthenticated profile reads are rate limited per client", async context => {
  const { profile, contributions } = await setup(context, { profileReadsPerMinute: 2 });
  await contributions.refreshSnapshot({ nowMs: NOW });
  assert.notEqual((await profile(ID.a)).status, 429);
  assert.notEqual((await profile(ID.a)).status, 429);
  assert.equal((await profile(ID.a)).status, 429);
});

test("contributor profile URLs serve the app shell", async context => {
  const staticDirectory = await mkdtemp(join(tmpdir(), "profile-spa-"));
  context.after(() => rm(staticDirectory, { recursive: true, force: true }));
  await writeFile(join(staticDirectory, "index.html"), "<main>4917 app shell</main>");
  const { baseUrl } = await setup(context, { staticDirectory });
  const response = await fetch(`${baseUrl}/contributors/${ID.a}`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /4917 app shell/);
  assert.equal((await fetch(`${baseUrl}/contributors/not-a-uuid`)).status, 404);
});
