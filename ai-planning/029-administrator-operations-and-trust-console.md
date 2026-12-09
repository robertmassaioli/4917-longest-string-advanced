# 029: Administrator operations and trust console

**Status:** Local implementation in progress
**Created:** 2026-12-09

## Summary

Build the administrator area as two focused screens, combining concepts **03 ·
Campaign operations** and **04 · Trust & review** from
[`026-administrator-console-designs.html`](026-administrator-console-designs.html):

1. **Campaign operations** — manage campaign dispatch and lifecycle, inspect
   validation and service health, manage candidate access blocks, and perform a
   guarded campaign reset.
2. **Trust & review** — review contributor evidence and assurance, grant or
   revoke Trusted contributor status, manage account roles and delegated admin
   capabilities, and inspect the related audit history.

Keep these as two distinct pages under the administrator area, with responsive
navigation between them. The administrator role controls entry to the area;
each action also requires its specific capability, checked by the server. The
screens are an operational interface for the account and trust model in
[Proposal 026](026-account-roles-and-trusted-contributors.md), not a replacement
for its authentication, storage, and trusted-submission rules.

**Implementation scope:** This proposal is being implemented in `web/local`
with SQLite and the Hono service. The AWS service directory has been removed
from this repository; DynamoDB implementation requirements below no longer
apply to this worktree.

## Goals

- Put high-impact campaign controls in a dedicated operations screen.
- Give trust decisions a review-oriented interface backed by contribution and
  discrepancy evidence.
- Make the administrator role, Trusted contributor status, candidate access,
  and individual admin capabilities distinct concepts in both data and UI.
- Make each change attributable to an administrator, recorded in an append-only
  audit history, and enforced at the Hono service boundary.
- Make campaign reset understandable, previewable, and resistant to accidental
  or stale writes.
- Support both desktop and mobile use without removing confirmations or
  permission checks on small screens.

## Screen 1: Campaign operations

Use concept 03 as the base layout. Show the selected campaign clearly in the
page header and place actions in separate cards so dispatch controls are not
confused with reset controls.

### Campaign status and dispatch

- Show campaign identity, lifecycle state, current campaign generation, and
  whether candidate dispatch is open.
- Provide **Pause dispatch** and **Resume dispatch** controls, guarded by
  `campaign.manage`.
- Pausing prevents new candidate ranges from being allocated. It does not
  silently discard work already assigned to a browser.
- Show whether outstanding leases are still active and explain the effect of
  each lifecycle transition before confirming it.
- Return the updated state from the API and refresh the screen from that
  persisted state; do not optimistically display a successful transition when
  the API rejected it.

### Validation and service health

- Summarize pending validation/replay work and link to the existing validation
  review surface, protected by `validation.read`.
- Show operational health for the API, allocator, and replay/validation
  workers, with timestamps and actionable unavailable states.
- Health status is read-only. It must not imply that a campaign is complete or
  that its results have passed validation.

### Candidate access blocks

- Show the number of accounts blocked from receiving future candidate ranges
  and link to the account search in Trust & review.
- Account blocking requires `campaign.block_candidates` and a reason.
- A block prevents future assignments. It does not delete account data, revoke
  or rewrite already submitted receipts, or erase completed contribution
  history. Existing leases follow the explicit cancellation/reassignment
  policy; the UI must show that effect before applying a block.

### Campaign reset danger zone

Place reset at the end of the page in a visually distinct danger-zone card. It
requires `campaign.reset` and has a multi-step flow:

1. Select the campaign by its stable ID and display its human-readable name,
   generation, and current status.
2. Preview exact counts and categories of records that will be cleared or
   invalidated, including candidate results, accepted-result aggregates,
   leaderboard snapshots, and validation progress. The preview must state
   which records will be retained.
3. Require the campaign to be paused. Show outstanding assignments and require
   the operator to acknowledge whether they will be revoked and returned to
   allocation.
4. Offer an export/backup step and report whether it completed. A backup
   failure blocks reset unless an explicitly authorized recovery procedure is
   used.
5. Require typed confirmation containing the campaign identity, followed by a
   final confirmation that repeats the previewed counts.
6. Submit an idempotent reset command tied to the preview version. If campaign
   state changes after preview, reject the stale confirmation and require a
   fresh preview.
7. Show progress and the final new campaign generation. A partially completed
   reset must be resumable and must not appear as a clean campaign.

Reset removes campaign result and progress data only. It retains account
identities, authentication sessions, account roles and capabilities, trust
history, and the immutable administrator audit log. Old receipts and browser
clients must not be able to submit into the new generation. Production reset
requires an additional operator safeguard configured outside this UI; a
development label or disabled button is not the safeguard itself.

## Screen 2: Trust & review

Use concept 04 as the base layout. Keep the evidence and review queue central,
and make permission changes available from the selected contributor's detail
view.

### Review dashboard and queue

- Show trusted-single-report coverage separately from replica-agreed,
  independently audited, and pending/disputed work.
- Show open discrepancy reviews and the current administrator's available
  capabilities so operators can tell which actions they may perform.
- Provide queue filters for suggested review, trusted contributors, disputed
  accounts, and blocked accounts.
- A contributor row should show stable account identity, verification state,
  activity summary, qualifying checked ranges, discrepancy history, and the
  reason the account is suggested for review. Do not label a person “eligible”
  solely from volume or tenure.
- Provide a read-only evidence view before enabling a trust change.

### Contributor and account detail

Selecting a person opens a responsive detail panel with distinct sections for
**Role & capabilities**, **Submission checking**, **Candidate access**, and
**Activity & audit history**. This provides the account-management actions
without adding a third top-level administrator screen.

- **Role:** User or Administrator. Promotion/demotion requires
  `accounts.grant_admin`, a reason, and confirmation naming the target.
- **Admin capabilities:** show the target administrator's individual grants,
  including `accounts.grant_admin`, `accounts.set_trusted`,
  `campaign.block_candidates`, `campaign.manage`, `campaign.reset`, and
  `validation.read`. Changing grants requires
  `accounts.manage_admin_capabilities` and an audited reason.
- **Submission checking:** Standard or Trusted contributor. Grant/revoke
  requires `accounts.set_trusted`, a reason, and confirmation of the effect on
  future assignments. Keep the policy explanation from Proposal 026 visible:
  trust skips routine independent double-checking only for eligible future
  work; structural checks, exact accounting, winner replay, anomaly handling,
  and audits remain.
- **Candidate access:** Allowed or Blocked. Change requires
  `campaign.block_candidates`, a reason, and a preview of effects on any
  outstanding leases.
- **Activity & audit:** show role, capability, trust, and block changes with
  actor, timestamp, reason, and request ID to administrators permitted to read
  the audit history. Do not expose magic-link tokens, OAuth secrets, or session
  cookies.

Every mutation requires a reason and a confirmation that states the target and
the exact permission or policy change. On success, refresh the account from the
server and show the effective timestamp. Failed mutations leave the displayed
state unchanged and provide a retryable error.

## Permission model

Retain the account roles and trust status from Proposal 026, and add explicit
capability grants for administrator actions. Role grants access to the
administrator area; capabilities authorize operations. Trusted contributor
status is a submission policy and never grants administrator access.

| Capability | Controls |
| --- | --- |
| `accounts.grant_admin` | Promote or demote an account's administrator role |
| `accounts.manage_admin_capabilities` | Grant or revoke individual administrator capabilities |
| `accounts.set_trusted` | Grant or revoke Trusted contributor status |
| `campaign.block_candidates` | Block or unblock future candidate assignments |
| `campaign.manage` | Pause or resume campaign dispatch and lifecycle controls |
| `campaign.reset` | Preview and execute a campaign reset |
| `validation.read` | Read validation/replay queues and their results |
| `admin.audit.read` | Read administrative audit history |

Capabilities are stored against stable application account IDs and loaded from
the server-side account store. Neither the browser nor Better Auth provider
metadata may set them. The bootstrap owner account
`robertmassaioli@gmail.com` begins with every capability. Initially, only an
account holding `accounts.manage_admin_capabilities` can delegate capabilities;
the bootstrap owner is the recovery authority. A capability holder cannot
grant capabilities they do not hold. Do not allow changes that leave the
system without an active administrator who can restore access.

Apply `requireRole("administrator")` and a matching capability guard to each
Hono route, then repeat authorization at the domain mutation boundary. Hide or
disable controls the current principal cannot use, but treat that only as UI
guidance. Return a generic forbidden response for unauthorized requests and
avoid revealing whether an account exists.

## Data, audit, and reset boundaries

- Store roles, capability grants, trust state, and candidate-access state in
  the application account domain keyed by account ID.
- Store campaign lifecycle and generation in campaign state, not in the React
  client or browser storage.
- Append an audit event for every successful mutation and rejected privileged
  attempt. Include actor and target account IDs, capability checked, old/new
  values, reason, timestamp, correlation ID, and campaign ID/generation when
  relevant. Do not store authentication secrets.
- Use conditional writes/version checks so concurrent administration cannot
  overwrite a newer state without detection.
- Implement equivalent behavior in local SQLite and AWS DynamoDB. Use
  transactions where available; for multi-step reset, use a durable,
  resumable operation record and idempotent stages rather than claiming an
  atomic all-at-once delete where the storage backend cannot provide one.
- Bind reset confirmation to the exact campaign generation and preview
  version. Make stale receipts from an earlier generation rejectable.

## Responsive behavior and accessibility

- Keep **Campaign operations** and **Trust & review** as explicit entries or
  tabs within the Administration area on desktop.
- On mobile, use compact secondary navigation between the two screens, preserve
  access to every action, and stack cards and controls into one column.
- Keep confirmation and reason fields in the normal document flow; do not make
  dangerous controls reachable only through hover or hidden desktop menus.
- Give controls labels that name both the target and effect. Announce async
  outcomes through accessible status/error regions and preserve keyboard focus
  when panels or confirmations open and close.
- Distinguish status by text and icon as well as color.

## Implementation sequence

1. [x] Extend Proposal 026's account contract with capability grants and candidate
   access state, migration defaults, local SQLite persistence, and audit events.
2. [ ] Add Hono routes and service-level guards for capability-aware account,
   campaign lifecycle, validation read, audit read, and reset operations.
   (Account controls, audit, administrator overview, and persisted dispatch
   pause/resume are implemented. Validation read and reset operations remain.)
3. [ ] Define a local SQLite reset workflow with preview, verified backup,
   pause/drain, generation increment, stale receipt rejection, idempotency, and
   resumable execution. Reset remains unavailable until these safeguards exist.
4. [x] Build the responsive Administration shell with two screens: Campaign
   operations and Trust & review.
5. [ ] Implement campaign health, dispatch controls, blocked-account shortcut, and
   the guarded reset workflow on Campaign operations. Persisted pause/resume and
   account blocking are implemented; the overview now reports the saved dispatch
   state. Detailed worker health and reset remain unavailable.
6. [ ] Implement evidence queue, account detail, role/capability/trust/access
   controls, and audit history on Trust & review. Account details, role/capability/
   trust/access controls, and audit history are implemented; evidence-backed
   review remains.
7. [ ] Add API and browser coverage for permission denial, capability delegation,
   reason/confirmation flows, reset races/retries, mobile behavior, and stale
   receipts. Local API coverage for permission denial, delegation, account
   changes, candidate blocking, and dispatch state is implemented. Initial
   Playwright coverage now checks regular-user denial, dispatch pause/status,
   and mobile navigation; browser account-change flows and reset-specific
   coverage remain.
8. [x] Cross-link this proposal from Proposal 026 and keep the permission registry
   there aligned with the local Hono routes.

## Acceptance criteria

- Administrators see the Administration area; regular users and guests cannot
  access its pages or APIs.
- A signed-in administrator sees exactly the capabilities granted to their
  account, and each mutation is rejected server-side when the corresponding
  capability is absent.
- An authorized operator can grant/revoke administrator role, delegated
  capabilities, Trusted contributor status, and candidate access with a
  required reason and an auditable confirmation.
- Trust changes affect future eligible assignments according to Proposal 026
  and do not relabel existing work or remove winner replay and anomaly checks.
- Campaign operations accurately displays persisted state for dispatch,
  validation workload, blocked accounts, and service health.
- A reset cannot begin without `campaign.reset`, an up-to-date preview, a
  paused campaign, explicit outstanding-lease handling, successful backup or
  approved recovery path, and typed confirmation.
- Reset preserves accounts, sessions, role/capability/trust history, and the
  append-only admin audit log; old-generation submissions cannot mutate the
  reset campaign.
- A reset interrupted partway can be safely resumed and is never shown as
  completed until all required stages finish.
- Local SQLite and AWS DynamoDB persist equivalent authorization, audit, and
  reset behavior.
- Both screens work at desktop and mobile widths and expose accessible labels,
  focus handling, status messages, and errors.

## Out of scope

- Changing the definition or acceptance policy of Trusted contributor work;
  that remains governed by Proposal 026 and the campaign assurance policy.
- Automatically granting trust or administrator capabilities based on
  contribution volume, provider identity, or client-supplied data.
- A third top-level account-directory screen; account lookup and detail are
  part of Trust & review.
- Resetting user accounts, authentication sessions, or the immutable admin
  audit history.
- General-purpose organization or campaign-scoped role hierarchies.
