import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AccountService } from "./account.ts";
import { AccountLoginService, accountSessionTokenHash, callbackUri } from "./account-login.ts";
import { LocalDomainService } from "../web/local/src/server/local-service.ts";
import { SqliteAccountStore } from "../web/local/src/auth/account-store.ts";

const origin = "https://example.test";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function setup(t: test.TestContext, provider: "google" | "github" = "google", fetch?: typeof globalThis.fetch) {
  const directory = mkdtempSync(join(tmpdir(), "account-login-"));
  const path = join(directory, "campaign.sqlite");
  const domain = new LocalDomainService(path);
  domain.ensureCampaign({ campaignId: "campaign", length: 1, evaluator: { semanticsRevision: "sem-v1", buildId: "build-v1" } });
  domain.createGuest("guest-login");
  const beforeRun = domain.createRun({ runId: "run-login", guestId: "guest-login", campaignId: "campaign" });
  let now = 1_800_000_000_000;
  const store = new SqliteAccountStore(path, { clock: () => now });
  const accounts = new AccountService(store, { clock: () => now, idFactory: () => "account-login" });
  const login = new AccountLoginService({ store, accounts, clock: () => now, fetch, tokenFactory: () => "t".repeat(43),
    randomValue: () => "s".repeat(43), config: { publicOrigin: origin, [provider]: { clientId: "test-client", clientSecret: "test-secret" } } });
  t.after(() => { store.close(); domain.close(); rmSync(directory, { recursive: true, force: true }); });
  return { domain, store, accounts, login, advance(ms: number) { now += ms; }, beforeRun };
}

function jwt(privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"], claims: Record<string, unknown>) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", kid: "test-key", typ: "JWT" })}.${encode(claims)}`;
  return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url")}`;
}

function googleFetch(fixtures: Record<string, Record<string, unknown>> = {}, options: { timeout?: boolean } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicJwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" };
  let nonce = "", authorizationScope = "";
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (options.timeout && url.hostname === "oauth.test") throw new DOMException("aborted", "AbortError");
    if (url.pathname === "/.well-known/openid-configuration") return Response.json({ issuer: "https://accounts.google.com",
      authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth", token_endpoint: "https://oauth.test/token", jwks_uri: "https://oauth.test/jwks",
      response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
      token_endpoint_auth_methods_supported: ["client_secret_basic"] });
    if (url.pathname === "/jwks") return Response.json({ keys: [publicJwk] });
    if (url.pathname === "/token") {
      const params = new URLSearchParams(String(init?.body));
      authorizationScope = params.get("scope") ?? "";
      const current = fixtures[params.get("code") ?? ""] ?? {};
      const nowSeconds = 1_800_000_000;
      const claims = { iss: "https://accounts.google.com", aud: "test-client", sub: "immutable-google-subject", iat: nowSeconds,
        exp: nowSeconds + 300, nonce, ...current };
      return Response.json({ access_token: "provider-token-never-persist", token_type: "Bearer", expires_in: 300,
        id_token: jwt(privateKey, claims) });
    }
    throw new Error(`unexpected Google request ${url}`);
  };
  return { fetch, get nonce() { return nonce; }, set nonce(value: string) { nonce = value; }, get scope() { return authorizationScope; } };
}

async function googleCallback(login: AccountLoginService, authUrl: URL, code = "code-ok", patch: Record<string, string> = {}) {
  const callback = new URL(callbackUri(origin, "google"));
  callback.searchParams.set("code", code); callback.searchParams.set("state", authUrl.searchParams.get("state")!);
  for (const [key, value] of Object.entries(patch)) callback.searchParams.set(key, value);
  return login.callback("google", callback, { guestId: "guest-login", guestSessionTokenHash: hash("guest-token") });
}

test("Google authorization uses openid-only scope, verified ID token, opaque session and claims guest without changing the run", async t => {
  const fixture = googleFetch();
  const context = setup(t, "google", fixture.fetch);
  const authUrl = await context.login.begin("google", { guestId: "guest-login", guestSessionTokenHash: hash("guest-token") });
  fixture.nonce = authUrl.searchParams.get("nonce")!;
  assert.equal(authUrl.searchParams.get("scope"), "openid");
  const result = await googleCallback(context.login, authUrl);
  assert.equal(result.accountId, "account-login");
  assert.equal(result.guestClaim, "claimed");
  assert.equal(await context.accounts.accountForSession(accountSessionTokenHash(result.sessionToken)), "account-login");
  assert.equal(await context.accounts.accountForSession(result.sessionToken), undefined, "raw token is not the session lookup key");
  assert.deepEqual(context.domain.getRun("run-login"), context.beforeRun, "linking identity does not change active run ownership or state");
});

test("Google library rejects expired, wrong issuer, nonce, audience and azp claims before account creation", async t => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["expired", { exp: 1_700_000_000 }], ["issuer", { iss: "https://attacker.example" }], ["nonce", { nonce: "wrong-nonce" }],
    ["audience", { aud: "other-client" }], ["authorized party", { aud: ["test-client", "other-client"], azp: "other-client" }],
  ];
  for (const [label, claims] of cases) {
    await t.test(label, async nested => {
      const fixture = googleFetch({ "code-ok": claims }); const context = setup(nested, "google", fixture.fetch);
      const authUrl = await context.login.begin("google", { guestId: "guest-login", guestSessionTokenHash: hash("guest-token") });
      fixture.nonce = authUrl.searchParams.get("nonce")!;
      await assert.rejects(googleCallback(context.login, authUrl));
      assert.equal(await context.store.accountForProvider({ provider: "google", issuer: "https://accounts.google.com", subject: "immutable-google-subject" }), undefined);
    });
  }
});

test("OAuth callback rejects wrong state/provider, guest cookie, denial and replay", async t => {
  const fixture = googleFetch(); const context = setup(t, "google", fixture.fetch);
  const authUrl = await context.login.begin("google", { guestId: "guest-login", guestSessionTokenHash: hash("guest-token") });
  fixture.nonce = authUrl.searchParams.get("nonce")!;
  const badState = new URL(callbackUri(origin, "google")); badState.searchParams.set("state", "invalid"); badState.searchParams.set("code", "code-ok");
  await assert.rejects(context.login.callback("google", badState, { guestId: "guest-login", guestSessionTokenHash: hash("guest-token") }), /attempt/);
  await assert.rejects(context.login.callback("github", new URL(callbackUri(origin, "github") + `?state=${authUrl.searchParams.get("state")}&code=code-ok`),
    { guestId: "guest-login", guestSessionTokenHash: hash("guest-token") }), /attempt/);
  const wrongGuest = { guestId: "guest-login", guestSessionTokenHash: hash("other-browser") };
  const wrongCookieUrl = new URL(callbackUri(origin, "google"));
  wrongCookieUrl.searchParams.set("state", authUrl.searchParams.get("state")!); wrongCookieUrl.searchParams.set("code", "code-ok");
  await assert.rejects(context.login.callback("google", wrongCookieUrl, wrongGuest), /attempt/);
  const denial = new URL(callbackUri(origin, "google")); denial.searchParams.set("state", authUrl.searchParams.get("state")!); denial.searchParams.set("error", "access_denied");
  await assert.rejects(context.login.callback("google", denial, { guestId: "guest-login", guestSessionTokenHash: hash("guest-token") }), /cancelled/);
  await assert.rejects(context.login.callback("google", wrongCookieUrl, { guestId: "guest-login", guestSessionTokenHash: hash("guest-token") }), /attempt/);
});

test("Google provider timeout remains isolated to login and missing credentials disable only that provider", async t => {
  const context = setup(t, "google", googleFetch({}, { timeout: true }).fetch);
  assert.equal(context.login.providerEnabled("github"), false);
  await assert.rejects(context.login.begin("github", { guestId: null, guestSessionTokenHash: null }), /not configured/);
  const authUrl = await context.login.begin("google", { guestId: null, guestSessionTokenHash: null });
  const callback = new URL(callbackUri(origin, "google")); callback.searchParams.set("state", authUrl.searchParams.get("state")!); callback.searchParams.set("code", "code-ok");
  await assert.rejects(context.login.callback("google", callback, { guestId: null, guestSessionTokenHash: null }));
  assert.deepEqual(context.domain.getRun("run-login"), context.beforeRun);
});

test("GitHub accepts authenticated immutable numeric ID only and does not retain provider token or username", async t => {
  let gitHubAuthorization: URL | undefined;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "github.com" && url.pathname === "/login/oauth/authorize") { gitHubAuthorization = url; throw new Error("authorization navigation should not fetch"); }
    if (url.hostname === "github.com" && url.pathname === "/login/oauth/access_token") {
      assert.match(String(init?.body), /code_verifier=/);
      return Response.json({ access_token: "provider-token-never-persist", token_type: "bearer", scope: "read:user" });
    }
    if (url.hostname === "api.github.com" && url.pathname === "/user") {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer provider-token-never-persist");
      return Response.json({ id: 123456789, login: "mutable-login", email: "unused@example.test" });
    }
    throw new Error(`unexpected GitHub request ${url}`);
  };
  const context = setup(t, "github", fetch);
  const authUrl = await context.login.begin("github", { guestId: null, guestSessionTokenHash: null });
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  const callback = new URL(callbackUri(origin, "github")); callback.searchParams.set("state", authUrl.searchParams.get("state")!); callback.searchParams.set("code", "code-ok");
  const result = await context.login.callback("github", callback, { guestId: null, guestSessionTokenHash: null });
  assert.equal(result.guestClaim, "none");
  assert.equal((await context.store.accountForProvider({ provider: "github", issuer: "https://github.com", subject: "123456789" }))?.accountId, result.accountId);
  assert.equal(await context.store.accountForProvider({ provider: "github", issuer: "https://github.com", subject: "mutable-login" }), undefined);
  assert.equal(gitHubAuthorization, undefined, "redirect is constructed locally without contacting provider during begin");
});
