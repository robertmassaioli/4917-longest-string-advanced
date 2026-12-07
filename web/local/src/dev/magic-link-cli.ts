import Database from "better-sqlite3";
import { relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { AccountService } from "../../../../shared/account.ts";
import { SqliteAccountStore } from "../auth/account-store.ts";
import { createLocalEmailAuth } from "../auth/email-auth.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const databasePath = resolve(root, process.env.P18_DATABASE_PATH ?? "web/local/data/campaign.sqlite");
const relativeDatabase = relative(root, databasePath);
if (!relativeDatabase || relativeDatabase.startsWith("..") || relativeDatabase.startsWith("/")) {
  throw new Error("Refusing to access a database outside this local project.");
}
if (process.env.P18_PROFILE !== "local" || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.AWS_EXECUTION_ENV || process.env.NODE_ENV === "production") {
  throw new Error("Magic-link development helper is available only in the local profile.");
}
const emailIndex = process.argv.indexOf("--email");
const email = emailIndex >= 0 ? process.argv[emailIndex + 1]?.trim().toLowerCase() : "";
if (!email || process.argv.length !== emailIndex + 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  throw new Error("Usage: npm --prefix web/local run auth:magic-link -- --email verified-user@example.test");
}

const db = new Database(databasePath, { readonly: true });
let user: { id: string } | undefined;
try {
  user = db.prepare('SELECT id FROM "user" WHERE lower(email) = lower(?) AND "emailVerified" = 1').get(email) as { id: string } | undefined;
} finally { db.close(); }
if (!user) throw new Error("That verified account does not exist in this local database. Run auth:seed-dev-users first.");

const store = new SqliteAccountStore(databasePath);
const accounts = new AccountService(store);
const messages: Array<{ to: string; url: string }> = [];
const origin = process.env.BETTER_AUTH_BASE_URL?.trim() || process.env.P18_PUBLIC_ORIGIN?.trim() || "http://127.0.0.1:8000";
const emailAuth = await createLocalEmailAuth({ databasePath, accounts, guests: { guestForTokenHash: () => undefined },
  env: { ...process.env, BETTER_AUTH_BASE_URL: origin }, captureEmail: message => { messages.push(message); } });
try {
  await emailAuth.auth.api.signInMagicLink({ body: { email, callbackURL: `${origin}/` }, headers: new Headers({ origin }) });
  const link = messages.find(message => message.to.toLowerCase() === email)?.url;
  if (!link) throw new Error("Better Auth did not produce a magic link.");
  console.log(link);
} finally {
  emailAuth.close();
  store.close();
}
