# 023: Add Better Auth email accounts and staged social sign-in

**Status:** Proposed
**Created:** 2026-12-07

## Superseding decision

Implementation follows [proposal 24](024-better-auth-magic-link.md): email
accounts use passwordless magic links, and the app does not retain password
hashes. The accepted identity-mapping and explicit account-linking constraints
below still apply; references in this proposal to creating or storing an email
password are superseded.

## Accepted decisions

### Q2. Existing provider identity mapping — accepted option A

Preserve each existing `(provider, issuer, subject) -> account_id` mapping and
require an authenticated, explicit link before associating a Better Auth user
or provider identity. Never merge accounts based only on matching email
addresses or profile data. Keep stable app account IDs, guest memberships,
and contribution identities unchanged. The person must prove control of the
existing account with a recent session and control of the new identity through
email verification or fresh provider authorization.

#### Q2 sequence: link email/password to an existing provider account

An existing Google/GitHub login first resolves through its exact provider
identity tuple to the existing stable app account ID. To add email/password,
the person must still have that authenticated account session and prove
control of the new email address through Better Auth verification. The
one-use link intent binds the pending identity to the initiating account and
session. The final mapping is committed only after both proofs pass.

```mermaid
sequenceDiagram
    actor Person
    participant Browser as Browser / React
    participant OAuth as Existing Google or GitHub
    participant API as App API and identity-link service
    participant Auth as Better Auth
    participant Email as Email delivery
    participant DB as Account and identity database

    Person->>Browser: Sign in with existing Google or GitHub login
    Browser->>OAuth: Complete provider authorization
    OAuth-->>API: Return provider, issuer, and subject
    API->>DB: Resolve exact provider identity tuple to stable account_id
    DB-->>API: Return existing account_id and legacy session
    API-->>Browser: Establish authenticated app session
    Person->>Browser: Choose Add email and password
    Browser->>API: Request an email identity link
    API->>DB: Confirm recent authenticated session and account_id
    API->>DB: Create short-lived, one-use link intent bound to account_id and session
    Person->>Browser: Submit new email and password
    Browser->>Auth: Create pending email user
    Auth->>DB: Store password hash and unverified Better Auth user
    Auth->>Email: Send verification link with link-intent state
    Person->>Email: Open verification email
    Email-->>Person: Show one-use verification link
    Person->>Browser: Follow link in the same browser session
    Browser->>Auth: Verify email token
    Auth->>DB: Consume token and mark Better Auth email verified
    Auth-->>API: Return verified user and link-intent state
    API->>DB: Recheck current session, intent, and verified user
    alt Intent is valid and email identity is unclaimed
        API->>DB: Atomically attach verified user to the same account_id
        DB-->>API: Preserve legacy provider mapping and guest memberships
        API-->>Browser: Confirm email login is linked to the existing account
    else Email identity is already linked to this same account
        API->>DB: Treat retry as idempotent success
        API-->>Browser: Confirm email login is linked to the existing account
    else Email identity is linked to a different account
        API->>DB: Make no changes and record a link conflict
        API-->>Browser: Ask person to sign into the other account to resolve explicitly
    else Session or link intent expired or invalid
        API->>DB: Make no changes and consume or expire the intent
        API-->>Browser: Require fresh sign-in and restart the link flow
    end
```

During the later Google/GitHub migration, apply the same rule to each external
provider identity: require a recent Better Auth session and a fresh provider
authorization, then compare the exact `(provider, issuer, subject)` tuple
with the preserved legacy mapping in a transaction. Attach it only if it is
unclaimed or already resolves to that same stable `account_id`; if it resolves
to another account, stop without merging or moving history.

### Q1. Local email delivery — accepted option A

Use Mailpit as the local SMTP sink and a separately configured transactional
sender in deployed environments. Better Auth's `sendVerificationEmail` and
`sendResetPassword` callbacks send the same messages and generated URLs in
both environments; local SMTP delivery is intercepted by Mailpit and never
falls back to a real sender. Bind Mailpit to loopback only. Mailpit documents
its default ports in its [Docker setup](https://mailpit.axllent.org/docs/install/docker/);
Better Auth documents the [verification callback](https://better-auth.com/docs/concepts/email)
and [password-reset callback](https://better-auth.com/docs/authentication/email-password).

Start the local mail sink in a terminal:

```sh
docker run --rm --name proposal18-mailpit \
  -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit
```

Leave it running while testing. Local API SMTP settings point to
`127.0.0.1:1025`; view captured messages at `http://127.0.0.1:8025`. Stop
Mailpit with Ctrl-C. The React app runs at `http://localhost:5174`; Vite
forwards its same-origin `/api/auth/*` requests to the local API at
`http://127.0.0.1:8000`. Configure Better Auth's public base URL to the
browser-visible Vite origin in development so email links return through that
proxy and preserve the app's local cookies.

With `requireEmailVerification` and `autoSignInAfterVerification` enabled, the
registration and verification sequence is:

```mermaid
sequenceDiagram
    actor Person
    participant Browser as Browser / React
    participant Vite as Vite proxy :5174
    participant API as Local API + Better Auth :8000
    participant DB as Local SQLite
    participant SMTP as Mailpit SMTP :1025
    participant Inbox as Mailpit web inbox :8025

    Person->>Browser: Open sign-up and enter email/password
    Browser->>Vite: POST /api/auth/sign-up/email
    Vite->>API: Forward same-origin auth request and guest cookie
    API->>DB: Store unverified user, password hash, and one-use verification token
    API->>SMTP: Send verification email with public Vite callback URL
    SMTP->>Inbox: Capture message, without external delivery
    API-->>Browser: Sign-up accepted and show check-your-email state
    Person->>Inbox: Open http://127.0.0.1:8025
    Inbox-->>Person: Display captured verification message and link
    Person->>Browser: Click link to http://localhost:5174/api/auth/verify-email?token=...
    Browser->>Vite: GET verification URL with local cookies
    Vite->>API: Forward verification request
    API->>DB: Validate and consume token, then mark email verified
    API->>DB: Create or find stable app account and Better Auth user mapping
    API->>DB: Link current guest if its cookie is valid, then create authenticated session
    API-->>Browser: Set HttpOnly session cookie and redirect to React app
    Browser->>Vite: GET /api/auth/get-session
    Vite->>API: Forward session request
    API->>DB: Resolve session and app-account mapping
    API-->>Browser: Return minimal signed-in account state
```

The one-use verification token is the only credential in the email link; the
password is never placed in a URL or email. The app account mapping and guest
membership operation must be idempotent. In production, the same Better Auth
callbacks target the configured sender and the callback URL uses the deployed
trusted origin; Mailpit is not enabled there.

Password reset uses the same capture path:

```mermaid
sequenceDiagram
    actor Person
    participant Browser as Browser / React
    participant Vite as Vite proxy :5174
    participant API as Local API + Better Auth :8000
    participant DB as Local SQLite
    participant SMTP as Mailpit SMTP :1025
    participant Inbox as Mailpit web inbox :8025

    Person->>Browser: Enter email on forgot-password form
    Browser->>Vite: POST /api/auth/request-password-reset
    Vite->>API: Forward reset request
    API->>DB: Create short-lived, one-use reset token
    API->>SMTP: Send reset email with public Vite callback URL
    SMTP->>Inbox: Capture message, without external delivery
    API-->>Browser: Show generic confirmation
    Person->>Inbox: Open captured reset email
    Inbox-->>Person: Display reset link
    Person->>Browser: Click link to http://localhost:5174/reset-password?token=...
    Browser-->>Person: Show React reset-password form with one-use token
    Person->>Browser: Enter a new password
    Browser->>Vite: POST /api/auth/reset-password with token and new password
    Vite->>API: Forward reset request
    API->>DB: Consume token, hash new password, apply session-revocation policy
    API-->>Browser: Confirm reset and return to sign-in
```

For ordinary UI testing, add a project command that seeds a small set of
verified local fixture accounts with documented test-only passwords; this
does not send mail. Keep at least one end-to-end test that registers a fresh
account, reads the actual verification email from Mailpit, and follows its
link, so the captured-email path is still covered.

### Q3. Deployment profile scope — accepted option A

Both the local and AWS deployment profiles must support Better Auth in the
first release of email/password login. Use the existing SQLite database for
local development and DynamoDB for AWS. Select or implement a Better Auth
persistence integration for each store before enabling the feature. Preserve
equivalent account, session, email-verification, password-reset, and
guest-linking semantics across both profiles. Do not enable email/password
on only one profile as a temporary rollout state.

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

Implement the local Node.js/SQLite and AWS/DynamoDB persistence integrations
as one feature slice. Do not silently disable an existing login provider;
enable the new email/password flow only after both profiles pass the same
account and session behavior checks.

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
- Provide Better Auth persistence integrations for local SQLite and AWS
  DynamoDB, with equivalent observable authentication and account behavior.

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
- Introducing profile-specific user-visible differences in registration,
  verification, sign-in, reset, session, or guest-history behavior.

## Milestone 1: email and password

### Server and storage

1. Pin and configure Better Auth as an ESM server dependency. Mount its
   handler under a same-origin `/api/auth/*` route in both deployment
   profiles. The local service is not Express; adapt the documented handler
   to its existing HTTP routing layer rather than introducing a second local
   server or forwarding authentication through Vite in production. Provide an
   equivalent AWS handler using the existing API/runtime boundary.
2. Use Better Auth's SQLite integration for local authentication tables and
   select or implement a Better Auth persistence integration for AWS
   DynamoDB. Apply additive, profile-appropriate storage changes: inspect
   generated SQLite schema and names first, and define the DynamoDB table,
   key, index, conditional-write, and item-versioning strategy. Better Auth's
   SQLite `account` table must not conflict with or replace the app's plural
   `accounts` table. Both integrations must pass the same behavioral contract
   for user creation, credential verification, verification tokens, reset
   tokens, sessions, and retries.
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
npm --prefix web/local run auth:seed-dev-users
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
- Run the same authentication contract suite against the local SQLite and
  AWS DynamoDB persistence integrations. Cover duplicate signup, verification-token
  consumption, password reset, session expiry/revocation, mapping idempotency,
  guest-history authorization, and concurrent retries.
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
- Validate the AWS DynamoDB Better Auth persistence integration against the existing
  account/runtime contract before enabling email/password there. A missing or
  incompatible adapter blocks release of this feature on both profiles.

## Rollout

Ship Milestone 1 behind an account-authentication capability/configuration
flag that is enabled only when both local and AWS persistence integrations,
migrations, email delivery, and shared contract tests are ready. The local
profile uses SQLite and Mailpit for development; AWS uses DynamoDB and its
configured email sender. If either integration
is not ready, keep the new email/password feature disabled in both profiles;
existing guest participation and current provider login continue to work.

After the first milestone has operated without account/history regressions,
implement the Google/GitHub migration as Milestone 2. Keep both login paths
available until existing provider identities and sessions have a tested
mapping to Better Auth users. Remove legacy OAuth plumbing only after that
mapping is complete and the rollback window has passed.
