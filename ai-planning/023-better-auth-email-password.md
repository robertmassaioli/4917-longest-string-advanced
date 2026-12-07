# 023: Add Better Auth email accounts and staged social sign-in

**Status:** Proposed
**Created:** 2026-12-07

## Open questions

### Q1. How should local development deliver verification and password-reset email?

**Why it matters:** Email/password accounts need email verification and a
recovery path. Local development should exercise those flows without sending
real messages to users or requiring production email credentials.

**Worked example:** A developer registers `dev@example.test`, receives a
verification link, and resets the password. The flow should be testable on a
local runtime without delivering a real email.

- **A — Capture mail locally and use a transactional provider in production.**
  Configure Better Auth with Mailpit as a local SMTP sink for development and
  an explicitly configured sender for deployed environments. Run Mailpit on
  loopback ports `1025` (SMTP) and `8025` (web inbox); open the inbox, inspect
  the captured verification or reset message, and follow its local link.
- **B — Use the production email provider in every environment.** This tests
  deliverability more closely, but risks sending test messages and requires
  credentials on developer machines.

**Recommendation: A.** The developer starts Mailpit with one local Docker
command, configures the local runtime's SMTP host as `127.0.0.1:1025`, and
views captured messages at `http://127.0.0.1:8025`. Better Auth's
`sendVerificationEmail` and `sendResetPassword` callbacks use the same
templates and generated URLs as deployed environments, but Mailpit intercepts
the SMTP delivery. Bind both ports to loopback and do not configure a local
fallback that forwards to a real sender. Select and configure the production
sender separately. Mailpit documents these default SMTP and web UI ports in
its [Docker setup](https://mailpit.axllent.org/docs/install/docker/); Better
Auth documents the [verification callback](https://better-auth.com/docs/concepts/email)
and [password-reset callback](https://better-auth.com/docs/authentication/email-password).

```sh
docker run --rm --name proposal18-mailpit \
  -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit
```

Leave this process running while using the local service; stop it with
Ctrl-C. Open the captured inbox in a browser at `http://127.0.0.1:8025`.

For ordinary UI testing, add a project command that seeds a small set of
verified local fixture accounts with documented test-only passwords; this
does not send mail. Keep at least one end-to-end test that registers a fresh
account, reads the actual verification email from Mailpit, and follows its
link, so the captured-email path is still covered.

### Q2. How should existing Google and GitHub identities map during migration?

**Why it matters:** Existing provider accounts own stable `account_id` values
and guest-history memberships. Better Auth user IDs must not silently create a
second app account for someone who already signed in with Google or GitHub.

**Worked example:** A person has guest history linked to the current Google
identity and later creates an email/password login with the same email address.
Matching the email automatically could link identities without proving
control of both logins.

- **A — Preserve the existing provider-to-account mapping and require an
  authenticated, explicit link.** Keep the stable app account ID; link the new
  Better Auth user or provider only after the person proves control of both
  identities.
- **B — Merge accounts automatically when verified email addresses match.**
  This is convenient, but identity providers may differ in email verification
  guarantees and matching can grant access to another account's history.
- **C — Create a separate app account for every Better Auth user.** This keeps
  the migration simple but strands history and contribution attribution unless
  accounts are linked later.

**Recommendation: A.** Never use email equality alone to merge app accounts.
Retain and test the current provider identity mapping until the social-login
migration is complete.

### Q3. Which deployment profiles must support Better Auth in the first release?

**Why it matters:** The local service stores account data in SQLite. The AWS
profile uses separate persistence adapters, so using Better Auth's SQLite
adapter does not automatically provide deployment parity.

**Worked example:** Email/password sign-in works against the local SQLite
runtime, while the AWS deployment still only accepts existing provider
sessions. The project would then have different account capabilities by
deployment.

- **A — Require both local and AWS profiles in the first release.** Select or
  implement a Better Auth persistence integration for each profile before
  enabling the feature. This preserves deployment parity but may expand the
  work substantially.
- **B — Ship local support first behind an explicit deployment capability.**
  Keep AWS behavior unchanged until its persistence integration is designed
  and validated. This delivers incrementally but temporarily exposes
  different login capabilities.

**Recommendation: B.** Do not claim parity until it is demonstrated. Use the
local SQLite profile as the first integration target; keep AWS accounts and
sessions working through their current adapter until a supported Better Auth
storage design is selected.

## Summary

Use Better Auth as the self-hosted authentication library for email/password
accounts. It owns password verification, password hashing, sessions,
verification tokens, and password-reset tokens; the application owns its
stable account IDs, guest-history memberships, contribution identities, and
authorization rules. The browser never reads or stores a password hash.

Roll out in two milestones. First add email/password sign-up and sign-in while
preserving the currently working Google and GitHub login paths. Later move
Google and GitHub sign-in onto Better Auth, with an explicit identity-linking
flow that preserves existing account IDs and guest history. Never merge
accounts merely because their email strings match.

The first implementation target is the local Node.js service and SQLite
database. Keep the AWS profile operational on its current account adapter
until its Better Auth persistence integration is designed. Do not silently
disable an existing login provider or claim identical capabilities across
profiles during that interval.

## Existing account model

The local runtime currently has Google/GitHub provider identities keyed by
`(provider, issuer, subject)`, opaque account-session cookies, and stable
`account_id` records. Guest histories are linked to those account IDs through
`guest_account_memberships`; one account can retain guest histories from
multiple devices. The browser treats account session status as a small API
contract and does not need provider tokens or profile claims.

Better Auth introduces its own user, account, session, and verification
records. Keep those records separate from the app's domain account and
contribution tables. Add an explicit mapping between a Better Auth user ID
and the existing stable `account_id`; do not replace guest IDs, account IDs,
or contribution identities with Better Auth IDs. Check table names and
migration behavior against the installed Better Auth version before running
schema generation against the shared SQLite file.

## Goals

- Offer email/password sign-up and sign-in through Better Auth in the first
  milestone.
- Require verified email before treating a new email account as fully
  established; provide verified email change and password-reset flows.
- Keep passwords and password hashes entirely on the server and use
  Better Auth's password hashing and session mechanisms rather than adding a
  parallel custom password implementation.
- Preserve guest participation, existing provider login, stable app account
  IDs, account history access, and contribution attribution.
- Link an initiating guest session to the signed-in account using the same
  verified, transactional membership rules already used by the account
  service.
- Keep authorization in the application service. A valid Better Auth session
  identifies a user but does not independently grant access to arbitrary
  guest histories or administrative actions.
- Add Google and GitHub to Better Auth in a later milestone, with explicit
  linking and migration from existing provider identities.
- Keep local and AWS account capabilities clearly documented while their
  persistence integrations differ.

## Non-goals

- Replacing the project's stable account IDs, guest IDs, contribution links,
  run records, or authorization policies with Better Auth user IDs.
- Automatically merging accounts by email address, provider profile data, or
  matching display names.
- Requiring sign-in for guest solving, campaign browsing, or public
  leaderboards.
- Adding enterprise SSO, organization management, roles, passkeys, or
  multi-factor authentication in the first milestone.
- Removing Google/GitHub login before the Better Auth social-provider
  migration is complete.
- Claiming local and AWS profile parity before both integrations have been
  exercised.

## Milestone 1: email and password

### Server and storage

1. Pin and configure Better Auth as an ESM server dependency. Mount its
   handler under a same-origin `/api/auth/*` route in the local runtime's HTTP
   routing layer. The current service is not Express; adapt the documented
   handler to the existing server rather than introducing a second server or
   forwarding authentication through Vite in production.
2. Use Better Auth's SQLite integration for its authentication tables. Apply
   an additive migration and retain the existing account and guest tables.
   Inspect the generated schema and names first; Better Auth's `account`
   table must not conflict with or replace the app's plural `accounts` table.
3. Add a mapping table from Better Auth user ID to stable application
   `account_id`. Create the app account and mapping transactionally when an
   email identity is verified and first accepted. Ensure retries are
   idempotent.
4. Resolve API principals from a valid Better Auth session and the mapping
   table. Keep guest principals valid for anonymous work. Initially retain
   the existing OAuth session/principal resolver alongside the new path so
   Google/GitHub login continues to work.
5. On successful email sign-in from an existing guest session, link that
   guest ID to the mapped account in the same fenced transaction used by the
   account service. A guest already linked to another account must not be
   moved implicitly.
6. Configure secure, HttpOnly, same-site cookies for the deployed origin.
   Local HTTP cookie settings may be relaxed only in the local development
   profile. Do not expose session tokens to React local storage.

### Email flows

- Provide registration, sign-in, sign-out, verification-pending, verification
  success/error, forgot-password, and reset-password views.
- Require email verification before creating or linking the durable
  application account, unless Better Auth's chosen flow can guarantee an
  equivalent verified identity before that boundary.
- Use generic responses where needed to avoid revealing whether an email
  address already has an account.
- Configure password policy and reset/session-revocation behavior explicitly;
  document the selected values rather than relying on defaults unnoticed.
- Deliver verification and reset messages through a mail adapter. Use local
  SMTP capture in development and a configured transactional sender in
  deployed environments. Keep sender credentials server-side.
- Keep the account session API response minimal. Do not return passwords,
  password hashes, access tokens, or unneeded provider claims to the browser.

### Local test accounts

Add a single command for predictable local sign-in fixtures:

```sh
npm --prefix local run auth:seed-dev-users
```

The command provisions a small documented set of reserved `.test` addresses,
for example `new-volunteer@example.test` and
`returning-volunteer@example.test`, with a known local-only password such as
`local-only-password`. It uses Better Auth's server-side sign-up and
verification APIs so the password is hashed by Better Auth and
`emailVerified` is set only after a valid generated verification token is
consumed. A test-only mail callback captures the token in-process for this
command; normal local sign-ups still send messages to Mailpit. The seed also
creates each fixture's application-account mapping and may attach a dedicated
guest fixture for history screens.

The command is idempotent for the documented fixture identities and never
resets or overwrites an unrelated account. If a fixture address already
exists but its password no longer matches the documented value, report that
clearly and require an explicit local-only reset option rather than silently
changing it. Refuse to run unless the runtime profile is local and the
database path is the configured local database; fail closed for AWS,
production, or ambiguous profiles. Do not include seed credentials in
production configuration or create an administrative-role user. The
documented password is for isolated local development only.

This is a project convenience command, not Better Auth's generic CLI. The
Better Auth CLI's documented `create-admin` command provisions an admin
identity; do not use it for ordinary volunteer fixtures or add the Admin
plugin solely to seed normal accounts. Better Auth's supported email sign-up
and verification APIs should supply the credential hashing and verified
state; the fixture command should consume the generated verification token
through that API rather than writing `emailVerified` or password hashes with
raw SQL.

### Compatibility and migration

- Keep the existing Google/GitHub callback endpoints and session cookies
  functional during Milestone 1.
- Add contract tests showing both the legacy OAuth session and a Better Auth
  session resolve to the same stable app account when explicitly mapped.
- Do not import a Google/GitHub email into Better Auth and assume it is the
  same identity. The second milestone must prove control of both sides before
  attaching an existing provider identity.
- Keep legacy session validation until active sessions expire or are revoked
  under a documented migration policy. Do not invalidate every existing
  session merely to enable new account creation.

## Milestone 2: Google and GitHub through Better Auth

1. Configure Google and GitHub as Better Auth social providers, using
   server-only client secrets and exact environment-specific callback URLs.
2. Add a signed-in account-link action. Require a recent authenticated
   session and a fresh successful provider authorization before attaching the
   external identity to the existing Better Auth user and app account.
3. Preserve the current `(provider, issuer, subject) -> account_id` mapping
   during cutover. For each existing provider identity, associate the
   corresponding Better Auth user with the existing account ID through the
   explicit link or a verified, auditable migration. Never infer the mapping
   from email alone.
4. Exercise duplicate callbacks, retries, provider cancellation, mismatched
   state, revoked sessions, already-linked identities, and accounts with
   multiple guest memberships.
5. After successful migration and a session-expiry window, remove the custom
   OAuth callback, attempt, and account-session paths additively. Retain
   account and guest-history records. Back up the database before schema
   changes and provide a forward recovery path; do not rewrite or discard
   published history.

## Browser and API behavior

The React app continues to call same-origin API routes and receives a
minimal authenticated/guest account state. Login and account creation are
explicit user actions; loading the page or returning to a campaign never
starts authentication or compute automatically. API routes that require an
account resolve the app account ID from the Better Auth session mapping,
then apply the existing guest-membership authorization rules.

The local Vite proxy may forward `/api/auth/*` to the local runtime for
development. It must not own auth state or transform credentials. Callback
and email verification URLs must use the actual local origin and port. The
production service should serve the application and auth endpoints from the
same trusted origin where practical.

## Validation plan

- Unit-test email-user-to-account mapping, idempotent creation, session
  principal resolution, and rejection of mismatched or missing mappings.
- Test guest-to-account linking, repeated linking, conflicting memberships,
  concurrent verification callbacks, and history visibility after login.
- Test registration, verification, sign-in, sign-out, password reset, and
  session revocation through the mail-capture flow.
- Test the local fixture command on a fresh local database, verify every
  fixture can sign in with its documented password, verify its email state
  and app-account mapping, and confirm it refuses AWS/production/ambiguous
  profiles without changing data.
- Verify password hashes are not plaintext, not returned through APIs, and
  not logged. Verify cookies have the intended HttpOnly, Secure, and
  SameSite attributes in each deployment profile.
- Test that public and guest routes remain available without an auth service
  or provider credentials, and that email delivery failures do not corrupt
  account or guest state.
- Retain Playwright coverage for guest and signed-in screens, and add tests
  for verification-pending, reset, expired-link, and auth-service-unavailable
  states.
- Validate additive SQLite migrations against a copy of a database containing
  existing accounts, sessions, provider identities, guest memberships, and
  contribution links. Confirm current account IDs and history remain intact.
- Before Milestone 2, test both current provider identities and Better Auth
  social identities against explicit linking and duplicate-account cases.
- For AWS, document the existing behavior until its Better Auth storage
  integration is approved and tested. Do not report feature parity while it
  differs.

## Rollout

Ship Milestone 1 behind an account-authentication capability/configuration
flag. The local profile enables Better Auth email/password after migrations
and mail capture are available. The AWS profile keeps its current provider
session behavior until Q3 is resolved and an integration is ready. Guest
work continues if Better Auth, email delivery, or a social provider is
unavailable.

After the first milestone has operated without account/history regressions,
implement the Google/GitHub migration as Milestone 2. Keep both login paths
available until existing provider identities and sessions have a tested
mapping to Better Auth users. Remove legacy OAuth plumbing only after that
mapping is complete and the rollback window has passed.
