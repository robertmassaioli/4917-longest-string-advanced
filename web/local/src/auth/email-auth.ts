import { betterAuth } from "better-auth";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import { magicLink } from "better-auth/plugins";
import Database from "better-sqlite3";
import nodemailer from "nodemailer";
import type { AccountService } from "../../../../shared/account.ts";
import type { ApplicationPort } from "../../../../coordinator/core/contracts.ts";

export interface LocalEmailAuthOptions {
  databasePath: string;
  accounts: AccountService;
  guests: Pick<ApplicationPort, "guestForTokenHash">;
  env?: Record<string, string | undefined>;
  captureEmail?: (message: { to: string; subject: string; url: string }) => void | Promise<void>;
}

function guestToken(headers: Headers): string | undefined {
  const value = headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith("p18_guest="));
  return value?.slice("p18_guest=".length) || undefined;
}

async function accountAndClaim(userId: string, headers: Headers | undefined, options: LocalEmailAuthOptions): Promise<void> {
  const accountId = await options.accounts.ensureBetterAuthAccount(userId);
  const token = headers && guestToken(headers);
  if (!token) return;
  const { createHash } = await import("node:crypto");
  const guestId = await options.guests.guestForTokenHash(createHash("sha256").update(token).digest("hex"));
  if (guestId) await options.accounts.claimCurrentGuest(guestId, accountId);
}

export async function createLocalEmailAuth(options: LocalEmailAuthOptions) {
  const env = options.env ?? process.env;
  const origin = env.BETTER_AUTH_BASE_URL?.trim() || env.P18_PUBLIC_ORIGIN?.trim() || "http://127.0.0.1:8000";
  const secureCookies = new URL(origin).protocol === "https:";
  const secret = env.BETTER_AUTH_SECRET?.trim() || "local-development-only-better-auth-secret-32";
  const database = new Database(options.databasePath);
  database.pragma("journal_mode = WAL");
  const smtp = nodemailer.createTransport({ host: env.MAILPIT_SMTP_HOST?.trim() || "127.0.0.1",
    port: Number(env.MAILPIT_SMTP_PORT ?? "1025"), secure: false });
  const deliver = async (to: string, subject: string, url: string) => {
    if (options.captureEmail) return options.captureEmail({ to, subject, url });
    await smtp.sendMail({ from: env.EMAIL_FROM?.trim() || "Matter Milestone <no-reply@example.test>", to, subject,
      text: `${subject}\n\n${url}`, html: `<p>${subject}</p><p><a href="${url}">Continue</a></p>` });
  };
  const auth = betterAuth({
    appName: "Matter Milestone",
    database,
    secret,
    baseURL: origin,
    trustedOrigins: ["http://localhost:5174", "http://127.0.0.1:5174", "http://localhost:8000", "http://127.0.0.1:8000", origin],
    advanced: { useSecureCookies: secureCookies, defaultCookieAttributes: { sameSite: "lax", httpOnly: true, secure: secureCookies } },
    session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24 },
    plugins: [magicLink({
      expiresIn: 60 * 5,
      storeToken: "hashed",
      rateLimit: { window: 60, max: 5 },
      sendMagicLink: async ({ email, url }) => deliver(email, "Your Matter Milestone sign-in link", url),
    })],
    hooks: {
      after: async context => {
        if (context.path === "/magic-link/verify") {
          const session = context.context.newSession;
          if (session?.user.emailVerified) await accountAndClaim(session.user.id, context.request?.headers, options);
        }
        return {};
      },
    },
  });
  try {
    await (await auth.$context).runMigrations();
    // Password sign-in has been retired. Remove any legacy credential hashes
    // while leaving each user's verified email identity and account mapping intact.
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'account'").get();
    if (tables) database.prepare('UPDATE "account" SET password = NULL WHERE password IS NOT NULL').run();
  } catch (error) {
    database.close();
    throw error;
  }
  return {
    auth,
    handler: toNodeHandler(auth),
    accountForRequest: async (request: import("node:http").IncomingMessage) => {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
      return session?.user.emailVerified ? options.accounts.accountForBetterAuthUser(session.user.id) : undefined;
    },
    profileForRequest: async (request: import("node:http").IncomingMessage) => {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
      return session?.user.emailVerified
        ? { name: session.user.name, email: session.user.email }
        : undefined;
    },
    close: () => database.close(),
  };
}
