import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AccountService } from "../../../../shared/account.ts";
import { SqliteAccountStore } from "../../src/auth/account-store.ts";
import { createLocalEmailAuth } from "../../src/auth/email-auth.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";

test("Better Auth email magic link creates and reuses a canonical application account mapping", async t => {
  const directory = mkdtempSync(join(tmpdir(), "better-auth-canonical-"));
  const path = join(directory, "campaign.sqlite");
  const domain = new LocalDomainService(path);
  const store = new SqliteAccountStore(path);
  const accounts = new AccountService(store, { idFactory: () => "canonical-email-account" });
  const links: string[] = [];
  const emailAuth = await createLocalEmailAuth({ databasePath: path, accounts, guests: domain,
    env: { NODE_ENV: "test", BETTER_AUTH_BASE_URL: "http://127.0.0.1:8000", BETTER_AUTH_SECRET: "test-secret-that-is-long-enough-for-better-auth" },
    captureEmail: message => { links.push(message.url); } });
  t.after(() => { emailAuth.close(); store.close(); domain.close(); rmSync(directory, { recursive: true, force: true }); });

  await emailAuth.auth.api.signInMagicLink({ body: { email: "person@example.test", callbackURL: "http://127.0.0.1:5174/" },
    headers: new Headers({ origin: "http://127.0.0.1:5174" }) });
  assert.equal(links.length, 1, "Better Auth delivers a magic link through the configured local email transport");
  const response = await emailAuth.handler(new Request(links[0]));
  assert.ok(response.status >= 300 && response.status < 400, "verified magic link redirects to the trusted callback");
  const setCookie = response.headers.get("set-cookie");
  assert.ok(setCookie?.includes("better-auth.session_token"), "successful verification sets a Better Auth session cookie");
  const cookie = setCookie!.split(";")[0];
  const accountId = await emailAuth.accountForRequest(new Headers({ cookie }));
  assert.equal(accountId, "canonical-email-account", "verified email user resolves through the canonical mapping");

  const mappingDb = (await import("better-sqlite3")).default;
  const inspect = new mappingDb(path, { readonly: true });
  try {
    const rows = inspect.prepare("SELECT better_auth_user_id, account_id FROM better_auth_account_mappings").all() as Array<{better_auth_user_id:string;account_id:string}>;
    assert.equal(rows.length, 1);
    assert.ok(rows[0].better_auth_user_id);
    assert.equal(rows[0].account_id, "canonical-email-account");
  } finally { inspect.close(); }
});
