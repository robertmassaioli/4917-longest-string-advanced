# 026: Account roles and trusted contributors

**Status:** In progress
**Created:** 2026-12-08

## Summary

Add two account roles:

- **User** — the default role for every new account.
- **Administrator** — can manage account roles and explicitly designate
  contributors as trusted.

Add a separate **Trusted contributor** status to an account. An administrator
can grant or revoke it. A trusted contributor's interval submission does not
need an independent second worker report or routine full-interval double-check.
This status is separate from role: an administrator is not automatically a
trusted contributor, and a trusted contributor is not an administrator.

This change must preserve the distinction between *accepting a report under a
single-contributor policy* and *independently verifying the interval*. Trust
does not skip structural/accounting checks, server replay of any claimed
winner, or anomaly and dispute handling. Reports accepted without a second
check must be labelled accordingly and must not be described as independently
audited or proven exhaustive.

## Existing project terminology and constraints

Proposal 018 uses **trusted worker** for an operator-designated evaluator, and
**Reliability** for evidence-based automatic contributor history. This proposal
uses **Trusted contributor** for a human account whose reports receive the
admin-configured single-report treatment. Keep these concepts distinct:

- A role controls which application actions an account may perform.
- Trusted contributor status changes the checking policy for that account's
  future work.
- Reliability is earned from qualifying checked evidence. It is not granted
  by an administrator and does not itself grant administrative permissions.

The current Q2 completeness policy in Proposal 018 remains unresolved. Before
trusted contributors can actually receive reduced checking, explicitly decide
how their reports count toward campaign completeness and the existing
assurance labels. The default interpretation proposed here is
**trusted-single-report coverage**, reported separately from replica-agreed
and trusted-audited coverage.

## Goals

- Protect administrative actions with server-side authorization.
- Give every registered account a predictable least-privilege default.
- Let administrators grant and revoke trust for a specific contributor.
- Apply trust only to work owned by that account, with an auditable decision.
- Preserve the current local SQLite and AWS DynamoDB deployment profiles.
- Make role and trust state visible to the signed-in account owner and to
  administrators without exposing provider secrets or unnecessary personal
  data.

## Proposed permission model

The administrator screens and local-service implementation are tracked in
[Proposal 029](029-administrator-operations-and-trust-console.md).

The initial implementation adds persisted administrator capability grants:
`accounts.grant_admin`, `accounts.manage_admin_capabilities`,
`accounts.set_trusted`, `campaign.block_candidates`, `campaign.manage`,
`campaign.reset`, `validation.read`, and `admin.audit.read`. New accounts
receive no administrator capabilities. Local SQLite stores the grants and
versioned append-only change history; the Hono account controls enforce the
matching capability both at the route and AccountService boundaries.
Campaign lifecycle/reset behavior, AWS DynamoDB persistence, and trusted-work
assignment policy remain to be implemented.

| Capability | User | Trusted contributor | Administrator |
| --- | ---: | ---: | ---: |
| Sign in, manage own session, view own account and contribution history | Yes | Yes | Yes |
| Create runs and submit assigned work | Yes | Yes | Yes |
| Receive ordinary independent checking under the active campaign policy | Yes | No routine second report for eligible future assignments | Same as user unless separately trusted |
| Change another account's role or trust status | No | No | Yes |
| Read administrative account-management views and trust audit history | No | No | Yes |

Trust does not give broader data access or change contribution credit. It is
not a role and cannot be requested or set by a user, provider callback, browser
field, or Better Auth user metadata supplied by the client.

Guests remain guests: they have no application role, cannot be trusted, and
continue under the ordinary guest checking policy. Signing in does not
automatically trust an account or promote linked guest history.

## Trusted submission policy

For an assignment issued while its owner is a Trusted contributor:

1. The server records the account ID, trust-policy version, and checking
   decision with the assignment.
2. The client submits the normal complete receipt and evidence manifest.
3. The server performs all existing ownership, lease-generation, version,
   interval-bound, result-size, duplicate, and exact-accounting checks.
4. The server replays every returned winner through the canonical evaluator
   and checks its exact score.
5. If those checks pass and there are no anomaly or dispute signals, the
   interval may be accepted without a second volunteer report or routine
   full-interval recomputation.
6. Record the outcome as **trusted-single-report**. Do not count it as
   replica-agreed or trusted-audited coverage. Preserve unpredictable audits,
   discrepancy escalation, and the ability to reopen or reassign disputed
   work under the campaign assurance policy.

A trust grant applies only to assignments created after the grant is effective.
A trust revocation immediately prevents new assignments from using the
single-report policy. At submission time, a revoked account's still-outstanding
assignments require the ordinary checking policy; a grant made after an
assignment does not remove checks already required. Store the decision and
policy version on each assignment/receipt so retries and later policy changes
cannot silently alter its assurance classification.

This policy reduces double-checking; it does not establish that the contributor
is infallible. An administrator's decision is an operational risk acceptance,
not cryptographic proof of honest execution. Every interval still needs an
explicit assurance classification in campaign progress and completion
reporting.

## Account and persistence design

Keep application authorization state in the application's account store, keyed
by the stable application `accountId`, rather than accepting role claims from
Google, GitHub, or the browser.

Add these fields to the application account record:

- `role`: `user` or `administrator`; default `user`.
- `trustStatus`: `untrusted` or `trusted`; default `untrusted`.
- `trustChangedAt`, `trustChangedByAccountId`, and a bounded
  `trustReason` for the most recent change.
- A monotonically increasing `authorizationVersion` for cache invalidation
  and concurrency checks.

Also write append-only administrative audit events for role and trust changes:
actor account ID, target account ID, old and new values, reason, timestamp, and
request correlation ID. Do not put email addresses, OAuth tokens, magic-link
tokens, or session secrets in these events.

Implement equivalent migrations in local SQLite and AWS DynamoDB. Keep account
identity and Better Auth session records compatible with the existing design.
DynamoDB remains the authoritative AWS persistence layer. Use conditional writes
for concurrent updates and idempotent audit event IDs; a partially failed
status change must not leave the account and audit history inconsistent. Where
the available storage transaction boundary cannot cover both writes, use a
durable outbox/event pattern and expose the change as pending until committed.

## Authentication and authorization

Better Auth continues to authenticate email magic links and the configured
Google and GitHub providers. After authentication, resolve the session to the
stable application account ID and load current role/trust state from the
application account store.

Add Hono authorization middleware and service-level guards:

- Authentication middleware resolves the session principal and current
  account authorization state.
- `requireRole("administrator")` protects all administrative routes.
- Sensitive account and contribution reads continue to enforce target
  ownership or administrator permission.
- Domain services repeat authorization checks at the mutation boundary so a
  route refactor cannot expose an unguarded operation.
- Do not rely on hidden navigation controls as an access-control mechanism.
- Refresh or invalidate cached authorization state after a change; permission
  revocation must take effect promptly for subsequent requests.

Return a generic forbidden response to authenticated non-admins. Do not reveal
whether a requested account ID exists through unauthorized account-management
endpoints.

## Administrator lifecycle and safeguards

The owner bootstrap account is the account whose **verified email address**
matches `robertmassaioli@gmail.com`, using case-insensitive comparison after
trimming surrounding whitespace. Do not apply provider-specific address
rewrites such as removing Gmail dots or `+` suffixes. This is the explicit
initial administrator bootstrap rule: after Better Auth successfully verifies
the email through a magic-link sign-in, automatically assign the account the
`administrator` role. The rule applies whether that account already exists or
is being created by the successful sign-in, and must be idempotent. A
user-supplied email, an unverified account, or client/provider metadata that
has not been verified by Better Auth must never trigger the grant.

Keep Better Auth email magic-link sign-in enabled so the owner can access this
account without a password. In production, the link must be delivered to the
verified mailbox; local development may use the existing development
magic-link retrieval flow. Never log or persist the magic-link token in the
authorization audit record.

The bootstrap grant provides all **administrator role** capabilities. It does
not automatically set `trustStatus=trusted`: Trusted contributor status is a
separate submission-checking policy, not an additional authorization role,
and must be granted explicitly if desired.

Do not make the first arbitrary signed-up user an administrator, add a public
administrator signup path, or ship a shared default admin credential. Keep a
local-only bootstrap command or explicit deployment-operator configuration
available for recovery if the configured owner account cannot sign in. Both
bootstrap paths must be idempotent and audited. Recovery commands must refuse
to run against production unless their explicit production mode is supplied.

For interactive administration:

- Require a recent authenticated session before changing roles or trust.
- Require a reason for each promotion, demotion, trust grant, and revocation.
- Prevent removal or demotion of the final active administrator.
- Do not allow an administrator to remove their own administrator role if
  doing so would leave the system without an administrator.
- Show a confirmation with the target account identity and the precise effect
  before saving.
- Allow an administrator to revoke their own Trusted contributor status; this
  is distinct from their administrator role.
- Log rejected attempts and rate-limit the administrative mutation endpoints.

## Web sequence: granting trust and accepting a report

```mermaid
sequenceDiagram
    actor Admin
    participant Browser as Browser / React
    participant API as Hono API
    participant Auth as Better Auth session
    participant Accounts as Application account store
    participant Audit as Admin audit log
    participant Worker as Volunteer browser
    participant Queue as Validation queue

    Admin->>Browser: Open account management
    Browser->>API: GET /api/admin/accounts with session cookie
    API->>Auth: Resolve current session
    Auth-->>API: Authenticated account ID
    API->>Accounts: Load current role
    Accounts-->>API: administrator
    API-->>Browser: Return bounded account list and trust state
    Admin->>Browser: Mark contributor trusted and enter reason
    Browser->>API: POST trust change with CSRF protection
    API->>Auth: Recheck session and recent authentication
    API->>Accounts: Conditionally update trust status and version
    API->>Audit: Append actor, target, reason, and change
    API-->>Browser: Show effective status and timestamp

    Worker->>API: Request work
    API->>Accounts: Load current account trust status
    API->>API: Record trust-policy version on new assignment
    API-->>Worker: Return assigned interval and policy classification
    Worker->>API: Submit result receipt and manifest
    API->>API: Validate ownership, lease, bounds, and accounting
    API->>Queue: Enqueue canonical replay for each claimed winner
    Queue-->>API: Winner replay outcome
    API->>API: Accept eligible report without routine second report
    API-->>Worker: Report trusted-single-report status
    API-->>Browser: Show pending or accepted assurance classification
```

A permission failure returns before account data or mutation details are
exposed. If winner replay is pending, the receipt remains pending; the
Trusted contributor status does not bypass replay.

## User experience

- Add an **Administration** entry to the responsive navigation only for
  administrators.
- Provide an account list with bounded search by stable account ID and verified
  email where available. Display role, trust status, creation date, and recent
  contribution summary.
- Provide separate controls for **Role: User / Administrator** and
  **Submission checking: Standard / Trusted contributor**.
- Make the effect explicit: “Trusted contributor reports skip routine
  independent double-checking. Structural checks and server winner replay
  still apply. Some reports can still be audited or reopened.”
- Show account owners their own role and trust status on My Account, including
  when the status changed. Do not expose the administrator who changed it or
  private reason text on the public profile.
- Clearly label trusted-single-report work in run receipts, contribution
  history, and campaign assurance summaries.

## Implementation sequence

1. Extend the shared account domain contract and local SQLite/AWS DynamoDB
   adapters with defaulted role/trust fields, version checks, migrations, and
   append-only audit events.
2. Add initial administrator provisioning for local development and a
   deployment-operator workflow for AWS. Ensure there is no open signup path
   to the administrator role.
3. Add Hono session principal resolution, administrator middleware, and
   service-level guards for management operations.
4. Add administrator APIs for bounded account search, role changes, and trust
   grants/revocations; protect writes with CSRF/origin checks, recent
   authentication, reasons, and audit events.
5. Add the responsive account-management interface and show the signed-in
   user's own role/trust state on My Account.
6. Thread the assignment's trust-policy version and checking classification
   through lease issuance, receipts, ingestion, contribution reporting, and
   recovery. Do not infer trust from the account's status at a later retry.
7. Update the campaign assurance policy and reporting so single-report
   acceptance is distinct from replica agreement and trusted full audits.
8. Migrate existing accounts to `role=user` and
   `trustStatus=untrusted`; verify no existing guest, account, run, or
   contribution ownership is changed.

## Acceptance criteria

- Every existing and newly created account is `user` and `untrusted` unless
  explicitly changed by an authorized administrator or bootstrap operator;
  a successfully verified sign-in for `robertmassaioli@gmail.com` is the
  documented exception and receives the `administrator` role automatically.
- The owner bootstrap rule runs only after Better Auth has verified the email,
  works for both existing and newly created accounts, and remains idempotent.
- The owner can sign in with a Better Auth email magic link without a password;
  the production flow delivers that link to the verified mailbox.
- The owner bootstrap rule does not implicitly mark the account as a Trusted
  contributor.
- A normal user cannot call administrative endpoints or mutate authorization
  fields by editing requests, cookies, OAuth data, or Better Auth user metadata.
- An administrator can grant and revoke trust and roles; each successful
  change is auditable and effective for subsequent requests and eligible new
  assignments.
- The final administrator cannot be accidentally removed, and bootstrap
  cannot run as an ordinary public request.
- A trusted contributor's eligible submission passes structural/accounting
  checks and server winner replay, skips routine second-reporter/full-interval
  checking, and receives the distinct trusted-single-report classification.
- A trusted contributor's malformed report, omitted-winner signal, conflicting
  evidence, failed winner replay, or policy anomaly remains rejectable,
  disputed, or eligible for independent audit.
- Guests and ordinary accounts remain on the existing checking path.
- Both local SQLite and AWS DynamoDB deployments enforce the same rules and
  persist equivalent audit evidence.
- Signed-in account pages show the user's own role and trust state; the admin
  interface and admin APIs are inaccessible to regular users.
- Existing account IDs, provider identities, guest claims, run ownership,
  receipts, and contribution history remain stable after migration.

## Out of scope

- Automatic promotion from Reliability to Trusted contributor.
- Trusting all administrators by default.
- Making account creation invite-only.
- Adding organization, team, or campaign-scoped roles.
- Skipping canonical replay of claimed winners or accepting malformed reports.
- Treating trust status as proof or as an assurance label equivalent to an
  independent audit.

