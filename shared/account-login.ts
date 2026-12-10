import { createHash, randomBytes } from "node:crypto";
import type * as OpenIdClient from "openid-client";
import type { AccountProvider, AccountStore, OAuthLoginAttempt, ProviderIdentity } from "./account.ts";
import { AccountService, checkedNow } from "./account.ts";

const GOOGLE_ISSUER = "https://accounts.google.com";
const GITHUB_ISSUER = "https://github.com";
const ATTEMPT_LIFETIME_MS = 10 * 60_000;
const ACCOUNT_SESSION_LIFETIME_MS = 30 * 24 * 60 * 60_000;
let openidClientPromise: Promise<typeof import("openid-client")> | undefined;
const openidClient = () => openidClientPromise ??= import("openid-client");

export interface OAuthClientConfig { clientId: string; clientSecret: string; }
export interface AccountLoginConfig {
  publicOrigin: string;
  google?: OAuthClientConfig;
  github?: OAuthClientConfig;
  timeoutMs?: number;
}
export interface AccountLoginOptions {
  store: AccountStore;
  accounts: AccountService;
  config: AccountLoginConfig;
  clock?: () => number;
  fetch?: typeof fetch;
  tokenFactory?: () => string;
  /** Test seam for state, PKCE and nonce generation; production uses cryptographic randomness. */
  randomValue?: (bytes: number) => string;
  /** Test seam for the OAuth protocol helpers. */
  openidClient?: () => Promise<typeof import("openid-client")>;
}
export interface GuestLoginBinding { guestId: string | null; guestSessionTokenHash: string | null; targetAccountId?: string | null; }
export interface AccountLoginResult { accountId: string; sessionToken: string; guestClaim: "none" | "claimed" | "already-linked"; linked?: boolean; mergeToken?: string; mergeAccountId?: string; }

/** OAuth begin/callback coordinator. Attempts are short-lived, single-use, and bound to one browser guest session. */
export class AccountLoginService {
  readonly #store: AccountStore;
  readonly #accounts: AccountService;
  readonly #config: AccountLoginConfig;
  readonly #clock: () => number;
  readonly #fetch: typeof fetch;
  readonly #tokenFactory: () => string;
  readonly #randomValue: (bytes: number) => string;
  readonly #openidClient: () => Promise<typeof import("openid-client")>;
  readonly #googleConfig = new Map<string, Promise<OpenIdClient.Configuration>>();

  constructor(options: AccountLoginOptions) {
    this.#store = options.store; this.#accounts = options.accounts; this.#config = options.config;
    this.#clock = options.clock ?? Date.now; this.#fetch = options.fetch ?? globalThis.fetch;
    this.#tokenFactory = options.tokenFactory ?? (() => randomBytes(32).toString("base64url"));
    this.#randomValue = options.randomValue ?? (bytes => randomBytes(bytes).toString("base64url"));
    this.#openidClient = options.openidClient ?? openidClient;
    validateOrigin(options.config.publicOrigin);
    if (!Number.isSafeInteger(options.config.timeoutMs ?? 5_000) || (options.config.timeoutMs ?? 5_000) < 100 ||
        (options.config.timeoutMs ?? 5_000) > 30_000) throw new RangeError("OAuth timeout must be between 100 and 30000 milliseconds");
  }

  providerEnabled(provider: AccountProvider): boolean { return !!this.#providerConfig(provider); }

  /** Creates and persists a fresh attempt before returning the provider redirect URL. */
  async begin(provider: AccountProvider, binding: GuestLoginBinding): Promise<URL> {
    const client = this.#providerConfig(provider);
    if (!client) throw new Error(`${provider} sign-in is not configured`);
    validateBinding(binding);
    const oidc = await this.#openidClient();
    const state = this.#randomValue(32), codeVerifier = oidc.randomPKCECodeVerifier();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(state)) throw new Error("random state generator returned an invalid value");
    const nonce = provider === "google" ? oidc.randomNonce() : null;
    const stateHash = sha256(state), now = checkedNow(this.#clock());
    const attempt: OAuthLoginAttempt = { stateHash, provider, expectedOrigin: this.#config.publicOrigin,
      guestId: binding.guestId, guestSessionTokenHash: binding.guestSessionTokenHash, codeVerifier, nonce,
      expiresAtMs: now + ATTEMPT_LIFETIME_MS, consumedAtMs: null, targetAccountId: binding.targetAccountId ?? null };
    const redirectUri = callbackUri(this.#config.publicOrigin, provider);
    const challenge = await oidc.calculatePKCECodeChallenge(codeVerifier);
    let authorizationUrl: URL;
    if (provider === "google") {
      const config = await this.#google(client);
      authorizationUrl = oidc.buildAuthorizationUrl(config, { redirect_uri: redirectUri, scope: "openid",
        state, nonce: nonce!, code_challenge: challenge, code_challenge_method: "S256",
        ...(binding.targetAccountId ? { prompt: "select_account", max_age: "0" } : {}) });
    } else {
      authorizationUrl = new URL("https://github.com/login/oauth/authorize");
      authorizationUrl.search = new URLSearchParams({ client_id: client.clientId, redirect_uri: redirectUri, scope: "read:user",
        state, code_challenge: challenge, code_challenge_method: "S256", ...(binding.targetAccountId ? { prompt: "login" } : {}) }).toString();
    }
    await this.#store.createOAuthLoginAttempt(attempt);
    return authorizationUrl;
  }

  /** Validates and consumes state before contacting a provider, then returns a local session token. */
  async callback(provider: AccountProvider, callbackUrl: URL, binding: GuestLoginBinding): Promise<AccountLoginResult> {
    validateBinding(binding);
    if (callbackUrl.origin !== this.#config.publicOrigin || callbackUrl.pathname !== `/api/account/callback/${provider}`)
      throw new TypeError("OAuth callback origin or path is invalid");
    const state = callbackUrl.searchParams.get("state");
    if (!state || state.length > 256) throw new TypeError("OAuth state is missing or invalid");
    const attempt = await this.#store.consumeOAuthLoginAttempt({ stateHash: sha256(state), provider, expectedOrigin: this.#config.publicOrigin,
      guestId: binding.guestId, guestSessionTokenHash: binding.guestSessionTokenHash, nowMs: checkedNow(this.#clock()), targetAccountId: binding.targetAccountId ?? null });
    if (!attempt || attempt.provider !== provider) throw new TypeError("OAuth login attempt is invalid, expired, or already used");
    const denial = callbackUrl.searchParams.get("error");
    if (denial) throw new TypeError(denial === "access_denied" ? "sign-in was cancelled" : "provider denied sign-in");
    const code = callbackUrl.searchParams.get("code");
    if (!code || code.length > 4096) throw new TypeError("OAuth authorization code is missing or invalid");
    const identity = provider === "google" ? await this.#googleIdentity(callbackUrl, attempt) : await this.#githubIdentity(code, attempt);
    if (attempt.targetAccountId) {
      const current = await this.#accounts.accountForProvider(identity);
      if (!current) {
        await this.#accounts.linkProvider(identity, attempt.targetAccountId);
        return { accountId: attempt.targetAccountId, sessionToken: "", guestClaim: "none", linked: true };
      }
      if (current.accountId === attempt.targetAccountId)
        return { accountId: attempt.targetAccountId, sessionToken: "", guestClaim: "none", linked: true };
      const mergeToken = this.#tokenFactory();
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(mergeToken)) throw new Error("merge token generator returned an invalid value");
      await this.#accounts.createMergeChallenge({ tokenHash: sha256(mergeToken), survivingAccountId: attempt.targetAccountId,
        mergedAccountId: current.accountId, proof: identity, expiresAtMs: checkedNow(this.#clock()) + ATTEMPT_LIFETIME_MS });
      return { accountId: attempt.targetAccountId, sessionToken: "", guestClaim: "none", mergeToken, mergeAccountId: current.accountId };
    }
    const account = await this.#accounts.signIn(identity);
    let guestClaim: AccountLoginResult["guestClaim"] = "none";
    if (attempt.guestId !== null) guestClaim = await this.#accounts.claimCurrentGuest(attempt.guestId, account.accountId);
    const sessionToken = this.#tokenFactory();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(sessionToken)) throw new Error("session token generator returned an invalid value");
    await this.#accounts.createSession(sha256(sessionToken), account.accountId, ACCOUNT_SESSION_LIFETIME_MS);
    return { accountId: account.accountId, sessionToken, guestClaim };
  }

  async #googleIdentity(callbackUrl: URL, attempt: OAuthLoginAttempt): Promise<ProviderIdentity> {
    const client = this.#providerConfig("google");
    if (!client) throw new Error("google sign-in is not configured");
    const oidc = await this.#openidClient();
    const config = await this.#google(client);
    const tokenSet = await oidc.authorizationCodeGrant(config, callbackUrl, { pkceCodeVerifier: attempt.codeVerifier,
      expectedState: callbackUrl.searchParams.get("state")!, expectedNonce: attempt.nonce!, idTokenExpected: true });
    const claims = tokenSet.claims() as Record<string, unknown> | undefined;
    if (!claims || claims.iss !== GOOGLE_ISSUER || typeof claims.sub !== "string" || claims.sub.length === 0 || claims.sub.length > 512)
      throw new TypeError("Google identity claims are invalid");
    const audience = claims.aud;
    if (!(audience === client.clientId || Array.isArray(audience) && audience.includes(client.clientId)) ||
        (Array.isArray(audience) && audience.length > 1 && claims.azp !== client.clientId))
      throw new TypeError("Google audience does not match this client");
    return { provider: "google", issuer: GOOGLE_ISSUER, subject: claims.sub };
  }

  async #githubIdentity(code: string, attempt: OAuthLoginAttempt): Promise<ProviderIdentity> {
    const client = this.#providerConfig("github");
    if (!client) throw new Error("github sign-in is not configured");
    const redirectUri = callbackUri(this.#config.publicOrigin, "github");
    const tokenBody = new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret,
      code, redirect_uri: redirectUri, code_verifier: attempt.codeVerifier });
    const tokenResponse = await this.#timedFetch("https://github.com/login/oauth/access_token", { method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: tokenBody });
    if (!tokenResponse.ok) throw new Error("GitHub token exchange failed");
    const tokenData: unknown = await tokenResponse.json();
    if (!tokenData || typeof tokenData !== "object" || typeof (tokenData as { access_token?: unknown }).access_token !== "string" ||
        !(tokenData as { access_token: string }).access_token || "error" in tokenData)
      throw new TypeError("GitHub token response is invalid");
    const accessToken = (tokenData as { access_token: string }).access_token;
    const userResponse = await this.#timedFetch("https://api.github.com/user", { headers: { authorization: `Bearer ${accessToken}`,
      accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } });
    if (!userResponse.ok) throw new Error("GitHub identity lookup failed");
    const user: unknown = await userResponse.json();
    const id = user && typeof user === "object" ? (user as { id?: unknown }).id : undefined;
    const subject = typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? String(id)
      : typeof id === "string" && /^[1-9][0-9]{0,19}$/.test(id) ? id : "";
    if (!subject) throw new TypeError("GitHub immutable numeric account ID is missing");
    return { provider: "github", issuer: GITHUB_ISSUER, subject };
  }

  async #google(client: OAuthClientConfig): Promise<OpenIdClient.Configuration> {
    const oidc = await this.#openidClient();
    let pending = this.#googleConfig.get(client.clientId);
    if (!pending) {
      pending = oidc.discovery(new URL(GOOGLE_ISSUER), client.clientId, { client_secret: client.clientSecret }, undefined,
        { [oidc.customFetch]: this.#timedFetch.bind(this) });
      this.#googleConfig.set(client.clientId, pending);
      pending.catch(() => this.#googleConfig.delete(client.clientId));
    }
    const config = await pending;
    config[oidc.customFetch] = this.#timedFetch.bind(this);
    return config;
  }

  #providerConfig(provider: AccountProvider): OAuthClientConfig | undefined {
    const candidate = this.#config[provider];
    if (!candidate || !candidate.clientId.trim() || !candidate.clientSecret.trim()) return undefined;
    return candidate;
  }

  #timedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const timeout = AbortSignal.timeout(this.#config.timeoutMs ?? 5_000);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return this.#fetch(input, { ...init, signal });
  }
}

export function accountSessionTokenHash(token: string): string { return sha256(token); }
export function callbackUri(origin: string, provider: AccountProvider): string { return `${origin}/api/account/callback/${provider}`; }
function sha256(value: string): string { return createHash("sha256").update(value, "utf8").digest("hex"); }
function validateOrigin(value: string): void {
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new TypeError("account public origin must be an absolute origin"); }
  if (parsed.origin !== value || !["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password)
    throw new TypeError("account public origin must be a canonical HTTP origin");
}
function validateBinding(binding: GuestLoginBinding): void {
  if ((binding.guestId === null) !== (binding.guestSessionTokenHash === null)) throw new TypeError("guest login binding is incomplete");
  if (binding.guestId !== null && (!binding.guestId || binding.guestId.length > 2048)) throw new TypeError("guestId is invalid");
  if (binding.guestSessionTokenHash !== null && !/^[a-f0-9]{64}$/.test(binding.guestSessionTokenHash)) throw new TypeError("guest session binding is invalid");
}
