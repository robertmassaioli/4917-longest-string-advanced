import Database from "better-sqlite3";
import { resolve, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ADMIN_CAPABILITIES, AccountService } from "../../../../shared/account.ts";
import { SqliteAccountStore } from "../auth/account-store.ts";
import { createLocalEmailAuth } from "../auth/email-auth.ts";
import { LocalDomainService } from "../server/local-service.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const databasePath = resolve(root, process.env.P18_DATABASE_PATH ?? "web/local/data/campaign.sqlite");
const relativeDatabase = relative(root, databasePath);
if (!relativeDatabase || relativeDatabase.startsWith("..") || relativeDatabase.startsWith("/")) {
  throw new Error("Refusing to seed outside the configured local project database.");
}
if (process.env.P18_PROFILE !== "local" || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.AWS_EXECUTION_ENV || process.env.NODE_ENV === "production") {
  throw new Error("Development fixtures can only be provisioned by the local development command.");
}

const fixtures = [
  { name: "New Volunteer", email: "new-volunteer@example.test" },
  { name: "Returning Volunteer", email: "returning-volunteer@example.test" },
  { name: "Development Administrator", email: "admin@example.test", role: "administrator" as const },
];
// Account storage references the local service's guests table. Initialize the
// domain schema first, matching the normal runtime startup order, so this also
// works against a brand-new development database.
const service = new LocalDomainService(databasePath);
const store = new SqliteAccountStore(databasePath);
const accounts = new AccountService(store);
const database = new Database(databasePath);
const captures: Array<{ to: string; subject: string; url: string }> = [];
let emailAuth: Awaited<ReturnType<typeof createLocalEmailAuth>> | undefined;

try {
  emailAuth = await createLocalEmailAuth({ databasePath, accounts, guests: { guestForTokenHash: () => undefined },
    captureEmail: message => { captures.push(message); } });
  for (const fixture of fixtures) {
    const captureStart = captures.length;
    const origin = process.env.BETTER_AUTH_BASE_URL?.trim() || process.env.P18_PUBLIC_ORIGIN?.trim() || "http://127.0.0.1:8000";
    await emailAuth.auth.api.signInMagicLink({ body: { name: fixture.name, email: fixture.email, callbackURL: `${origin}/` }, headers: new Headers({ origin }) });
    const message = captures.slice(captureStart).find(item => item.to === fixture.email);
    if (!message) throw new Error(`Better Auth did not produce a sign-in link for ${fixture.email}`);
    const response = await emailAuth.auth.handler(new Request(message.url, { headers: { origin } }));
    if (!response.ok && response.status !== 302 && response.status !== 303) throw new Error(`Magic-link verification failed for ${fixture.email} (${response.status})`);
    const user = database.prepare('SELECT id, "emailVerified" FROM "user" WHERE email = ?').get(fixture.email) as { id: string; emailVerified: number } | undefined;
    if (!user?.emailVerified) throw new Error(`Magic link did not verify ${fixture.email}`);
    const accountId = await accounts.accountForBetterAuthUser(user.id);
    if (!accountId) throw new Error(`Application account mapping was not created for ${fixture.email}`);
    const authorization = await accounts.ensureAuthorization(accountId, fixture.role === "administrator"
      ? { role: "administrator", capabilities: [...ADMIN_CAPABILITIES] }
      : { role: "user", capabilities: [] });
    console.log(`${fixture.email}: ready for magic-link sign-in (account ${accountId}, role ${authorization.role})`);
  }
} finally {
  emailAuth?.close();
  store.close();
  database.close();
  service.close();
}
