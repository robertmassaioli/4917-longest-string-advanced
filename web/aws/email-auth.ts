import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { betterAuth } from "better-auth";
import { magicLink } from "better-auth/plugins";
import { dynamoDBAdapter } from "@bjorntech/betterauth-dynamodb";
import nodemailer from "nodemailer";
import { createHash } from "node:crypto";
import type { AccountService } from "../../shared/account.ts";

export interface AwsEmailAuthOptions {
  client: DynamoDBClient;
  tableName: string;
  secret: string;
  publicOrigin: string;
  emailFrom: string;
  smtpHost: string;
  smtpPort: number;
  smtpUser?: string;
  smtpPassword?: string;
  accounts: AccountService;
  guestForTokenHash(tokenHash: string): Promise<string | undefined>;
}

function guestToken(headers: Headers): string | undefined {
  return headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith("p18_guest="))?.slice("p18_guest=".length);
}

async function accountAndClaim(userId: string, headers: Headers | undefined, options: AwsEmailAuthOptions): Promise<void> {
  const accountId = await options.accounts.ensureBetterAuthAccount(userId);
  const token = headers && guestToken(headers);
  if (!token) return;
  const guestId = await options.guestForTokenHash(createHash("sha256").update(token).digest("hex"));
  if (guestId) await options.accounts.claimCurrentGuest(guestId, accountId);
}

export function createAwsEmailAuth(options: AwsEmailAuthOptions) {
  if (options.secret.length < 32) throw new TypeError("BETTER_AUTH_SECRET must contain at least 32 characters");
  const mailer = nodemailer.createTransport({ host: options.smtpHost, port: options.smtpPort,
    secure: options.smtpPort === 465, ...(options.smtpUser ? { auth: { user: options.smtpUser, pass: options.smtpPassword ?? "" } } : {}) });
  const auth = betterAuth({
    appName: "Matter Milestone",
    database: dynamoDBAdapter({ tableName: options.tableName,
      client: DynamoDBDocumentClient.from(options.client, { marshallOptions: { removeUndefinedValues: true } }),
      ttl: { fields: { session: "expiresAt", verification: "expiresAt" } },
      indexedFields: { user: ["email"], session: ["token", "userId"], account: ["userId", "providerId", "accountId"], verification: ["identifier"] },
    }),
    verification: { disableCleanup: true },
    secret: options.secret,
    baseURL: options.publicOrigin,
    trustedOrigins: [options.publicOrigin],
    advanced: { useSecureCookies: true, defaultCookieAttributes: { sameSite: "lax", httpOnly: true, secure: true } },
    session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24 },
    plugins: [magicLink({
      expiresIn: 60 * 5,
      storeToken: "hashed",
      rateLimit: { window: 60, max: 5 },
      sendMagicLink: async ({ email, url }) => { await mailer.sendMail({ from: options.emailFrom, to: email,
        subject: "Your Matter Milestone sign-in link", text: `Sign in: ${url}` }); },
    })],
    hooks: { after: async context => {
      if (context.path === "/magic-link/verify") {
        const session = context.context.newSession;
        if (session?.user.emailVerified) await accountAndClaim(session.user.id, context.request?.headers, options);
      }
      return {};
    } },
  });
  return {
    auth,
    handler: (request: Request) => auth.handler(request),
    accountForRequest: async (request: Request) => {
      const session = await auth.api.getSession({ headers: request.headers });
      return session?.user.emailVerified ? options.accounts.accountForBetterAuthUser(session.user.id) : undefined;
    },
    profileForRequest: async (request: Request) => {
      const session = await auth.api.getSession({ headers: request.headers });
      return session?.user.emailVerified
        ? { name: session.user.name, email: session.user.email }
        : undefined;
    },
  };
}
