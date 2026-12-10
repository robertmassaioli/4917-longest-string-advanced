# 027: Database structure improvements

## Open questions

### Q1. Which table should be the canonical application account?

**Why it matters:** The current database has both `accounts` and `app_accounts`. OAuth identities are stored directly on rows in `accounts`, while Better Auth user mappings point to `app_accounts`. Adding provider linking without choosing one durable account principal risks creating two account IDs for the same person or making sessions and contribution history disagree about ownership.

**Worked example:** A person first signs in with Google and receives account ID `google-account-id`. Later they sign in with email through Better Auth and receive `email-account-id`. If those flows create separate principals, linking GitHub to one of them still leaves contribution history and sessions split across two accounts.

**Options:**

- **A — Use `accounts` as the canonical principal:** Keep account IDs there, move provider fields into a child identity table, and migrate `app_accounts` IDs and Better Auth mappings into the canonical account set. This aligns with the existing OAuth session foreign key, but requires auditing and migrating Better Auth account IDs.
- **B — Use `app_accounts` as the canonical principal:** Move OAuth sessions and OAuth identity ownership to `app_accounts`. This aligns with the Better Auth mapping table, but requires migrating the current OAuth account/session relationship.
- **C — Keep both as separate account classes:** Add provider linking only within each class. This minimizes immediate migration but preserves separate account concepts and makes cross-method linking harder.

**Recommendation: A — Use `accounts` as the canonical principal.** Existing provider sign-in and `account_sessions` already use its IDs as application account IDs. Migrate `app_accounts` references additively, preserving IDs and validating the mapping before retiring the duplicate table. The tradeoff is a migration of Better Auth mappings and any dependent data.

**Resolution: Accepted — Option A.** `accounts` is the canonical application principal. Startup migration preserves existing account IDs and migrates Better Auth user mappings, validates dependent rows and foreign keys, and only then retires `app_accounts`. Guest-owned data and guest memberships are handled separately under Q6 and are deleted without migration. Better Auth continues to own its email users and sessions; `better_auth_account_mappings` maps those users to canonical `accounts.account_id` values.

### Q2. How should a person link another provider to an existing account?

**Why it matters:** The system must prove that the person controls both the existing account and the new provider identity. Linking based only on provider-supplied email addresses can merge accounts that belong to different people or that use shared, changed, or unverified email addresses.

**Worked example:** A person is signed in with Google and chooses “Add GitHub.” The GitHub callback returns an identity already linked to another account. The product needs a defined outcome; silently moving that identity could give the current user access to the other account.

**Options:**

- **A — Require an authenticated session and an explicit link action:** Complete a fresh OAuth flow, then attach the verified provider subject to the signed-in account. If that identity already belongs to another account, stop and offer recovery rather than merging automatically.
- **B — Automatically merge matching provider emails:** Convenient when emails match, but relies on email equivalence and verification behavior across providers and can merge the wrong accounts.
- **C — Allow linking only through an administrator or support process:** Gives tighter manual control but makes routine account setup slower and harder to self-serve.

**Recommendation: A — Require an authenticated session and an explicit link action.** It proves control of both sides without treating email as a stable identity. The cost is an extra sign-in step when adding a provider.

**Resolution: Accepted and implemented — Recommendation A.** Provider linking requires an authenticated session and an explicit action, with fresh provider authorization bound to the initiating account. If the provider identity is already linked to another account, normal linking stops and offers the explicit account-merge flow in Q3; accounts never merge silently.

### Q3. What should happen to existing accounts that a person wants to combine?

**Why it matters:** Adding a second login method to one account is different from merging two already-created application accounts. A migration must not silently combine sessions, contribution records, guest memberships, or audit history.

**Worked example:** A user has an existing Google account with past contribution history and an email account created later. If the user signs into one and links an identity that is already attached to the other, the implementation needs to preserve ownership and explain whether historical data moves.

**Options:**

- **A — Support identity linking only; handle existing duplicate accounts through a separate reviewed recovery/merge flow:** Keeps this proposal bounded and avoids silent data movement, but may require support when a user has already created duplicates.
- **B — Build a self-serve account merge flow in this proposal:** Resolves duplicates in-product, but adds ownership proofs, conflict rules, audit requirements, and migration complexity.
- **C — Never merge accounts:** Simple to enforce, but leaves duplicate accounts and histories permanently separate.

**Recommendation: A — Support identity linking only, with a separate reviewed recovery/merge flow for existing duplicates.** It delivers multiple sign-in methods without making account merging an implicit side effect. The merge policy remains a separate design decision before any merge tooling is built.

**Resolution: Accepted and implemented — Option B, with automatic self-serve consolidation after explicit confirmation.** A person must be signed in to one account, re-authenticate the identity attached to the other account, review the accounts being combined, and confirm the merge. After confirmation, the signed-in account remains the surviving account and the system performs the merge without a support review. Login identities and account-owned contribution/validation history move to that account; accepted contributions and reliability totals combine. The survivor keeps its account ID, RoboHash UUID, and alias when it has one; if it has no alias, the user may retain the other account's alias if it is still available. Release any non-retained alias. Historical validation worker IDs are rewritten to the survivor, and original assignment identities are retained as merge evidence so existing distinct-worker adjudications remain auditable without changing accepted outcomes.

### Q4. How should the system compare aliases when enforcing global uniqueness?

**Why it matters:** A uniqueness constraint needs one stable comparison rule. If `Ada` and `ada` are treated as distinct, users may see duplicate-looking names even though the database technically considers them different.

**Worked example:** An existing account uses `Ada`. Another user tries to claim `ada`. With exact-string uniqueness the second claim succeeds; with normalized case-insensitive uniqueness it is rejected consistently.

**Options:**

- **A — Compare exact stored strings:** Simple and preserves current spelling exactly, but allows aliases that differ only by capitalization or Unicode normalization to coexist.
- **B — Compare a normalized key:** Keep the chosen display spelling, but enforce uniqueness on a server-generated key made from trimmed NFKC-normalized, locale-independent lowercase text. This is more predictable for users but needs explicit normalization and migration handling.

**Recommendation: B — Compare a normalized key.** It makes global uniqueness match what users generally perceive as the same alias. The tradeoff is that the normalization rule becomes part of the stored-data contract and must be versioned carefully if it changes.

**Resolution: Accepted and implemented — Recommendation B.** Preserve the user's display spelling and enforce global uniqueness on a server-generated key made from trimmed NFKC-normalized, locale-independent lowercase text. The signed-in account page lets users set or change an alias, opt in to displaying it, and receives a clear conflict message directing them to choose another alias. The key normalization remains a stored-data contract and must be versioned if its rules change.

### Q5. How should job validation and contribution credit work without an award ledger?

**Why it matters:** Account totals replace the award ledger, so the source job must retain enough current credit state to make acceptance and retries idempotent. The job-level validation result is distinct from the candidate-range decision: passing one result does not necessarily accept the range or earn credit. Q7 defines when the raw evidence used by these decisions can be removed.

**Worked example:** An untrusted primary assignment causes one replay job to be queued immediately for a distinct account. They may run concurrently. If both individually valid results agree, the range is accepted and both jobs are credited once. If both pass but disagree and exactly one worker was trusted at assignment time, the trusted result is accepted and the untrusted result is recorded as discrepant. Otherwise a third distinct account receives a tie-break only when both results individually passed. A two-of-three agreement accepts and credits the agreeing jobs; an indecisive result goes to administrator review without credit. A trusted primary does not trigger a routine replay, though already-active verification may finish without reopening an accepted range.

**Resolved job and credit policy:** [Proposal 029](029-candidate-range-validation-state-machine.md) defines the complete job and range states, lease lifecycle, validation, adjudication, reliability, review, and cleanup eligibility. In brief:

1. A job lease expires only until its submission arrives. Expiry before receipt requeues the same job with a fresh expiry and a higher generation; a late submission is rejected. An on-time receipt closes the lease, and later validation is not subject to that expiry.
2. Only individually passing results can vote in pair or three-way agreement. Invalid results reduce Reliability whether the worker is trusted or not; an invalid trusted result also requires critical review and never enters a tie-break.
3. A trusted result can resolve a discrepancy against an untrusted passing result without a tie-break. Otherwise, two matching passing results among the three accept; no agreement means review and no credit until an administrator resolves it.
4. Apply each accepted job's credit once, atomically updating the account aggregate and the job's current credited state. Do not retain a separate award ledger. Repeated submissions, adjudication, or review decisions must not apply credit twice.
5. Reliability starts at 5; successful individual validation adds 1, a three-way agreeing pair gets 1 additional point each, the three-way outlier loses 10, and below-zero accounts receive no new assignments. The individually invalid-result decrease is versioned and idempotent; its current implementation value is 2 points.

**Options:**

- **A — Keep current credit state on the source work record:** Store the applied amount/category and whether it is currently credited on the job or accepted report. Update account totals in the same transaction as that state transition. Corrections reverse the current amount once, using the source record and assurance evidence for explanation. This avoids a separate ledger but does not preserve a complete history of every intermediate total.
- **B — Retain a compact adjustment ledger:** Store aggregate totals on accounts but keep one event row per correction. This preserves correction history, but retains a growing event table and part of the storage cost the proposal aims to remove.
- **C — Never change credited totals after award:** Keeps writes simple, but leaves incorrect totals in place when later evidence invalidates work.

**Recommendation: A — Keep current credit state on the source work record.** The source job and range decision provide the assurance outcome. Apply each accepted job's credit once in the same transaction that updates the account aggregate and the job's credited state. Keep the complete state-machine and trust rules in Proposal 029; Q5 does not define an alternative lifecycle.

**Resolution: Accepted — Recommendation A, with the validation and adjudication policy defined by Proposal 029.** Store current credited amount/state on the accepted job and aggregate contribution on the account. Do not use a separate award ledger. The accepted job/range transitions, reliability effects, trusted-result rule, tie-break, and review behavior are resolved by Proposal 029. This resolves the policy question; replacement of the existing contribution ledger and wiring the state machine into the running service remain implementation work.

### Q6. How should existing guest-owned data be handled when removing guest identities?

**Why it matters:** Current runs and contribution identities can refer to a guest ID, and guest-to-account membership tables associate some guest IDs with signed-in accounts. Because the service has not launched in production and there is no production data to preserve, this project does not need to migrate or reconcile those guest records before removing the guest structure.

**Worked example:** A development database contains guest G, a run owned by G, and a membership linking G to account A. When the guest structure is removed, delete G and its guest-owned history, including the run and membership. Do not rewrite the run as account-owned or migrate its contribution totals to A.

**Options:**

- **A — Migrate every linked guest identity to its account and retain unresolved legacy records for review:** Reassign data only where an explicit membership proves the account owner. Keep unresolved data available until it can be reviewed or deliberately expired. This preserves attributable history but needs a one-time reconciliation.
- **B — Delete guest-owned data without migration:** Since there is no production data to preserve, delete guest records and their dependent guest-owned history, then remove the guest tables and references. This avoids ownership reconciliation and migration work; any development guest history is lost.
- **C — Keep the guest tables indefinitely as a legacy compatibility layer:** Avoids an immediate data migration but keeps the structure and complexity this improvement intends to remove.

**Recommendation: B — Delete guest-owned data without migration.** The service is not running in production, so there is no production guest data to preserve. Delete guest identities and their dependent records, then remove the guest tables and references without backfilling account ownership.

**Resolution: Accepted — Recommendation B.** Delete all guest-owned data, including development guest history and dependent records, and remove the guest schema without migrating guest records or contribution totals to accounts. This is a pre-production cleanup decision, not an instruction to delete any deployed production data.

### Q7. What evidence should remain after a job is finished, under Q5's state transitions?

**Why it matters:** Raw evidence must remain while it can affect individual validation, pair/tie-break adjudication, administrator review, credit, or dependent ingestion. Once those decisions are terminal, compact provenance and credited state must still explain the accepted outcome.

**Worked example:** A range is accepted, but a dependent ingestion operation is still pending. Keep its raw result until ingestion completes. If the range is indecisive and under review, keep all three results until an administrator selects a passing result or rejects all and restarts the range. After adjudication and ingestion finish, raw receipts can be cleared while compact decision and attribution records remain.

**Options:**

- **A — Purge operational job and raw receipt data only after Q5's job state is cleanup-terminal, retaining compact state and winner provenance:** Minimizes long-term storage while preserving the facts needed for contribution totals, run history, winner listings, and later explanations or corrections. Requires moving those read paths off raw job/receipt rows before deleting them and retaining each accepted job's adjudication and current-credit state.
- **B — Retain all job and receipt rows indefinitely:** Simplest for audit and history, but database usage grows with every processed range.
- **C — Delete all job-linked evidence as soon as validation completes:** Saves the most space, but breaks run history and removes the provenance needed to explain credited work and validated winners.

**Recommendation: A — Purge raw operational evidence only after the Q5 state is cleanup-terminal and retain compact summaries.** Proposal 029 defines the eligibility boundary: adjudication and credit must be terminal, any review must be resolved, dependent ingestion must be complete, and no pending job may still need the evidence. Preserve job/range identity, terminal validation outcome, account attribution, trust snapshot, compact canonical finding and evaluator version, expiry-cycle history, current credited state, reliability events, and validated-winner provenance. There is no fixed post-decision retention window for raw receipts.

**Resolution: Accepted — Recommendation A, with eligibility rules defined by Proposal 029 Q5.** Clear raw evidence only after adjudication and dependent ingestion finish and no active or queued work or review depends on it. Keep compact decisions, credit, reliability, and provenance. This resolves what evidence to retain and when it becomes cleanup-eligible. It does not mean the automated cleanup mechanism is implemented: [Proposal 033](033-validation-evidence-cleanup.md) separately proposes how the running service should discover and process eligible ranges.

### Q8. How long should expired lease-request idempotency records remain?

**Why it matters:** A `lease_requests` row lets a retry with the same `(account_id, request_id)` receive the original assignment or a stable expired response after that assignment expires. Deleting the row immediately means a delayed retry with the same ID could be interpreted as a new request and allocate another range. Improvement 8 removes persistent runs, so the idempotency key is account-scoped and applies across all of that account's clients.

**Worked example:** The server grants request `R`, but the response is lost. When its lease expires, the exact same candidate range is immediately returned to the campaign queue for a fresh assignment; the expired job is excluded from active-work limits and progress. The old request record remains an idempotency tombstone, so retrying `R` returns a non-allocating expired/waiting outcome and cannot block another request with a fresh ID. If cleanup later deletes R, a sufficiently delayed retry could be treated as a new request.

**Options:**

- **A — Keep a compact idempotency tombstone through a documented retry grace period:** On submission or expiry, delete the full lease-request row and retain only the account/request key, campaign, and terminal outcome until the grace period ends. Afterward the client must use a new request ID for a new request. This bounds storage while preserving safe retries within a published window.
- **B — Retain every request row indefinitely:** Prevents reuse of old request IDs, but leaves one row per lease request indefinitely.
- **C — Delete rows immediately at lease expiry:** Minimizes storage, but makes a late retry indistinguishable from a new request.

**Recommendation: A — Use a bounded retry window with a compact tombstone.** Define the grace period as part of the API contract, keep enough state to return a stable expired outcome during that window, and require new IDs for new logical requests. Expire the tombstones in bounded batches after the window. Expired-range requeue is immediate and independent of tombstone retention; tombstones never reserve or withhold candidate ranges.

**Resolution: Accepted — 24-hour retry window.** On submission or lease expiry, remove the full request payload and retain only the account/request key, campaign, and retry-until timestamp. The tombstone remains until 24 hours after the original lease expiry. A retry with that ID during the window returns `waiting`; a fresh ID may receive an expired range immediately. The running maintenance pass prunes expired tombstones in bounded batches. Clients must use a new request ID after the 24-hour window.

### Q9. What should replace persistent run-level state?

**Why it matters:** The current server groups assignments under a `run_id`, with candidate allowance, state, stop condition, expiry, and outstanding counters split between `runs` and `run_lifecycle`. If a run is only a client-side session for asking for and processing candidate ranges, this grouping duplicates information that can be represented by each account-owned assignment and account-level limits.

**Worked example:** An account processes three candidate ranges sequentially, pauses the browser, then returns later. With run tables, those ranges and counters are grouped under a persistent run. Without runs, each range is owned directly by the account and campaign; the browser retains its sequential processing configuration while the server derives outstanding leases and progress across all of that account's browser sessions.

**Options:**

- **A — Remove persistent runs:** Keep UI configuration and sequential processing state in the client. Store each job/range directly against its account and campaign, and enforce server-side outstanding-work limits across all sessions for that account. Derive active work from jobs and durable progress from compact account/campaign/range summaries. This matches the account-and-range ownership model, but removes persistent server-side run grouping and requires replacing run-scoped APIs.
- **B — Keep `runs` as durable batches:** Preserves server-side stop conditions, counters, and history grouping, but retains a parent record that is not needed to identify the account or candidate range.
- **C — Keep only `run_lifecycle` and remove `runs`:** Reduces one table, but leaves a run identity and its lifecycle state as a server-side concept.

**Recommendation: A — Remove persistent runs.** Treat a run as a client-side processing session, not a database entity. The server should authorize and account for each candidate-range assignment directly against the signed-in account, while enforcing safety limits from account-level job state and assignment-level lease state. Do not persist run-level candidate allowances, allocated/submitted counters, stop conditions, or lifecycle state. Lease-request idempotency is keyed by `(account_id, request_id)` so retries from another session cannot allocate duplicate work. Expired leases return their exact range to the queue immediately and are excluded from active-work computations; a request tombstone cannot delay or prevent reassignment.

**Resolution: Accepted and implemented — Recommendation A.** Persistent run tables and run-scoped APIs are removed. Candidate-range jobs and request idempotency are account-owned, account-wide limits apply across sessions and campaigns, campaign progress is derived from jobs and receipts, and client-side processing preferences and stop state remain local. An expired lease immediately requeues the same range, which is excluded from active-work counts; stale request metadata does not block a fresh request from receiving it. Q8's 24-hour retention policy is implemented under Improvement 7.

## Status and metadata

**Status:** In progress — 6 recommendations implemented, 1 partially implemented, 1 not implemented<br>
**Created:** 2026-12-08<br>
**Current improvement count:** 8

## Summary

This proposal is a running register of database-structure improvements and their implementation status. Improvements 1, 2, 3, 5, 7, and 8 are implemented: authenticated account identity linking and confirmed merging, globally unique aliases, cursor-derived certified suffix skips, direct account ownership with guest identity removal, 24-hour lease-request tombstones, and removal of persistent runs. Improvement 6 is partially implemented: cleanup eligibility and bounded raw-evidence cleanup exist, but no periodic worker is installed while the worker decision remains open in Proposal 033. Improvement 4 remains proposed: account contribution aggregates require a separately decided runtime crediting integration. Q6 is decided: guest-owned data is deleted without migration because the service has not launched in production. Q5's validation/credit policy and Q7's evidence-retention policy are resolved by Proposal 029.

The current database inventory is documented in [`notes/database-structure.md`](notes/database-structure.md). Each improvement below records whether its recommendation is implemented, partially implemented, or still proposed; a status only changes to implemented when its acceptance criteria are met.

## Improvement register

### Improvement 1 — Separate application accounts from provider identities

**Implementation status:** Implemented. `accounts` is the canonical principal, `account_identities` stores provider tuples separately, and startup migration moves legacy provider rows and Better Auth mappings onto that principal. A signed-in user can explicitly start provider linking; OAuth state is bound to that account and fresh provider authorization is requested. An identity already attached elsewhere produces a short-lived merge review, and merging requires explicit confirmation after reauthentication. The confirmed merge keeps the signed-in account, moves provider identities, Better Auth mappings, sessions, and account-owned contribution/validation history, combines accepted credits and reliability totals, preserves the survivor's RoboHash and alias when present, releases the other alias, and records an audit event. Guest-owned data follows the deletion policy in Q6. Historical validation worker IDs are rewritten to the survivor; original assignment identities are retained as merge evidence so distinct-worker adjudication remains auditable, while accepted outcomes remain intact ([`account-store.ts`](../web/local/src/auth/account-store.ts), [`auth routes`](../web/local/src/server/http-api/routes/auth.ts), [`OAuth flow`](../shared/account-login.ts)).

**Problem today:** The OAuth `accounts` table stores `provider`, `issuer`, and `subject` on the account row. Its `account_id` is the primary key, so an account row represents one provider identity. `AccountService.signIn` looks up the exact provider identity and creates a new account ID when it is not found. As a result, signing in with another provider can create a second application account instead of another login method for the first one.

The database also has an `app_accounts` table used by Better Auth mappings. The current schema therefore has two account-shaped tables with different authentication paths. See [`account-store.ts`](../web/local/src/auth/account-store.ts#L17) and [`account.ts`](../shared/account.ts#L4).

**Goal:** Represent a stable application account separately from the authentication identities that can access it. A person can add or remove supported login identities without changing the account ID that owns their sessions and contribution history.

**Proposed target shape:**

```mermaid
erDiagram
    accounts ||--o{ account_identities : owns
    accounts ||--o{ account_sessions : has

    accounts {
        TEXT account_id PK
        INTEGER created_at_ms
    }
    account_identities {
        TEXT provider PK
        TEXT issuer PK
        TEXT subject PK
        TEXT account_id FK
        INTEGER linked_at_ms
    }
    account_sessions {
        TEXT token_hash PK
        TEXT account_id FK
        INTEGER created_at_ms
        INTEGER expires_at_ms
        INTEGER revoked_at_ms
    }
```

The provider identity is the immutable tuple `(provider, issuer, subject)`, not an email address or display name. The tuple must be globally unique so one external identity cannot authorize two application accounts. An account may own multiple identity rows. Sessions continue to reference the stable application account.

**Linking behavior:** A signed-in user explicitly starts a link flow, freshly authenticates with the provider being added, and the server attaches the validated provider subject to the current account. Do not auto-link or merge accounts based only on matching email addresses. If the identity is already attached to another account, stop normal linking and offer the short-lived, explicit review-and-confirm merge flow from Q3.

**Migration outline:**

1. Decide the canonical account principal in Q1 and inventory account IDs and references in both current account tables.
2. Add the provider identity table with a unique provider/issuer/subject key and a foreign key to the canonical account table.
3. Backfill each existing OAuth provider tuple onto the account ID it currently resolves to. Preserve account IDs so existing sessions and guest memberships remain attributable.
4. Migrate Better Auth account mappings onto the canonical principal without assuming email equality means account equality.
5. Change sign-in lookup to resolve a provider identity to its account ID, and add an authenticated provider-link flow.
6. Verify referential integrity and account-resolution behavior before removing obsolete provider columns or the duplicate account table.

Migration must be additive and preserve the existing ability to sign in during rollout. Do not remove source columns or account rows until the backfill and all referencing records have been checked.

**Acceptance criteria:**

- One application account can have both Google and GitHub identities linked.
- Signing in through either linked identity resolves to the same account ID and contribution history.
- A provider identity cannot be linked to two accounts, and a failed link attempt does not reassign it.
- A provider identity that is not yet linked follows the explicit account-creation flow; it is not attached by matching email alone.
- Existing OAuth sessions and Better Auth mappings retain their intended account owner through migration. Guest memberships and guest-owned history are deleted without migration under Q6.
- Account identity linking and any later account merge behavior are auditable.
- Merge confirmation is bound to the signed-in surviving account and a fresh OAuth proof for an identity attached to the account being merged. It expires, can be used once, and does not change anything before explicit confirmation.
- The account the user is signed into survives with its account ID and RoboHash UUID. Its alias is kept when present; otherwise the other alias may be retained. The released alias is available for future use.
- Both accounts' Better Auth mappings and sessions, provider identities, contribution entries, winning-result history, and validation worker history resolve to the surviving account. Guest-owned data is deleted under Q6. Accepted credits and validation reliability totals are combined; already adjudicated validation outcomes are retained.

### Improvement 2 — Require globally unique contribution aliases

**Implementation status:** Implemented. Startup migration adds and backfills `alias_key` using trimmed Unicode NFKC normalization and locale-independent lowercase, then creates a unique index. If preexisting normalized collisions are found, startup reports the affected account IDs and stops before modifying alias rows; it never renames an alias automatically. Alias writes check uniqueness in a transaction, opted-out aliases continue to reserve their key, and account suppression clears the alias/key and prevents ordinary profile edits from reclaiming one ([`contribution-store.ts`](../web/local/src/stores/contribution-store.ts#L24), [`alias writes`](../web/local/src/stores/contribution-store.ts#L148), [`alias migration`](../web/local/src/stores/contribution-store.ts#L248)).

**Problem today:** `contribution_aliases.account_id` is the primary key, but `alias` has no unique constraint or unique index. Multiple accounts can therefore choose the same alias. The alias table stores each account's display name, public opt-in state, and suppression/deletion state; it is used to label public contribution snapshots and validated-winner listings. See [`contribution-store.ts`](../web/local/src/stores/contribution-store.ts#L24) and [`winner-read-store.ts`](../web/local/src/stores/winner-read-store.ts#L30).

**Goal:** No two accounts may hold the same alias. Keep the alias as a display name, not an identity key. `account_id` remains the internal owner key.

**Proposed behavior:**

- Enforce uniqueness across every non-null stored alias, whether or not its owner has opted into public display. Opting out hides the alias from public listings but continues to reserve it.
- Preserve the user's display spelling in `alias` and enforce uniqueness on a server-generated `alias_key`.
- Build `alias_key` from the trimmed alias using Unicode NFKC normalization and locale-independent lowercase conversion. A change to this normalization rule requires an explicit migration.
- When the alias is cleared or suppressed, set both `alias` and `alias_key` to `NULL`; that releases the name. A suppressed contributor cannot reclaim an alias through the ordinary profile update path.
- Reject a new alias or rename if its key is already held. Do not silently change another account's alias.

**Proposed storage change:** Add nullable `alias_key` to `contribution_aliases` and a unique index on it. Every non-null `alias` must have a corresponding key; an absent alias has no key. The unique index applies regardless of `opted_in` or `deleted` status, so suppression must clear the key in the same transaction that clears the alias.

**Migration outline:**

1. Compute normalized keys for existing non-null aliases and report collision groups before changing the schema.
2. If collisions exist, ask the affected account owners to choose new aliases; do not pick replacements automatically. Do not create the unique index until collisions are resolved.
3. Add and backfill `alias_key`, validate that every non-null alias has its matching key, then add the unique index.
4. Update alias creation, rename, opt-out, and suppression paths to maintain the alias and key atomically.
5. Keep public snapshots and winner views gated by the existing opt-in and suppression checks; uniqueness does not make an alias public.

**Acceptance criteria:**

- Two accounts cannot hold the same normalized alias key.
- Aliases differing only by case or canonical compatibility normalization collide under the proposed key rule.
- An opted-out account continues to reserve its non-null alias while remaining absent from public listings.
- Clearing/suppressing an alias clears its key and prevents the suppressed account from setting another alias through ordinary profile editing.
- Conflicts are reported to users; the server never silently renames another account.
- Existing collisions are resolved before the uniqueness constraint is enabled, with no account's alias changed without an explicit choice.

### Improvement 3 — Compute certified suffix skips without storing each range

**Implementation status:** Implemented. Allocation derives certified skips from `campaigns.next_id` and advances that cursor inside the existing immediate allocation transaction. New databases do not create `certified_suffix_ranges`; startup validates that every legacy certificate end is at or before its campaign cursor, then drops the obsolete table.

**Problem today:** When candidate allocation reaches a suffix range covered by a checked halt proof, the server inserted a row into `certified_suffix_ranges` and advanced the campaign cursor. The row stored bounds, representative candidate, candidate count, proof ID, outcome, score, and timestamp, but allocation never read it; the skip decision is derived from the cursor and generalizer. See [`local-service.ts`](../web/local/src/server/local-service.ts#L803) and [`certified-suffix-generalizer.ts`](../coordinator/core/certified-suffix-generalizer.ts#L15).

**Goal:** Keep only the state needed to resume allocation and recover work. Do not persist one certificate row per deterministically skipped range.

**Proposed behavior:**

- Keep a durable campaign cursor (`campaigns.next_id`) that identifies the next candidate position to consider. Advance it past a certified range in the same transaction that evaluates and accepts the certificate.
- On allocation, run the checked generalizer at that cursor. If the current range matches a supported proof, advance the cursor to the end of the range and continue. If it does not match, allocate ordinary work from that position.
- Keep assigned ranges in `jobs`; use the existing lease state to identify work in progress and the return/ready-range records to recover expired or stopped work.
- Remove `certified_suffix_ranges` after confirming no runtime, reporting, backup, or operational workflow depends on its historical rows. If proof audit history becomes necessary, add an explicit bounded or exportable audit mechanism rather than making per-range rows part of candidate allocation state.

**Storage invariant:** The campaign cursor and current/recoverable assignment records are sufficient to resume deterministic candidate allocation. A certified range is skipped because the checked rule applies at the cursor, not because a prior certificate row exists. Cursor updates must remain transactional with allocation so a crash cannot cause an assigned or skipped range to be lost or processed twice.

**Migration outline:**

1. Confirm with a repository-wide query and operational review that `certified_suffix_ranges` is not consumed by a report, audit, backup, or restore path.
2. At startup, verify every legacy certificate end is at or before the campaign's durable `next_id`; if any cursor is behind a recorded skip, abort startup without dropping the table.
3. Drop the obsolete table after validation because no certificate-history export is required for this deterministic skip policy.
4. Derive skips with the checked generalizer and update `next_id` in the allocation transaction without inserting per-range rows.
5. Verify that restart, concurrent allocation, and unsupported-range fallback continue from the durable cursor while active and returned assignments remain recoverable.

**Acceptance criteria:**

- A certified suffix range is recognized and skipped from the campaign cursor without inserting a per-range database row.
- Cursor advancement and the next assignment are atomic and safe across process restart.
- Active ranges remain recoverable from assignment/lease records, and expired or stopped ranges remain available for reassignment.
- Unsupported patterns are not skipped and continue through ordinary candidate assignment.
- No runtime correctness path requires `certified_suffix_ranges` to exist or be queried.
- The database does not accumulate one row for every proof-based skipped range.

### Improvement 4 — Store contribution totals on accounts instead of an award ledger

**Implementation status:** Proposed; not implemented. The contribution store still creates and writes `contribution_ledger` and `contribution_pending` ([`contribution-store.ts`](../web/local/src/stores/contribution-store.ts#L12), [`contribution-store.ts`](../web/local/src/stores/contribution-store.ts#L107)).

**Problem today:** `contribution_ledger` stores a row for each awarded unit and adjustment, including contributor, category, amount, source/event IDs, policy and weight versions, and evidence references. Public totals are computed by scanning those events into snapshot aggregates. This makes the ledger an event history whose size grows with awarded work. The design in Proposal 018 also calls for append-only ledger adjustments when credits are corrected; this improvement changes that storage choice while preserving assurance checks and duplicate-credit protection. See [`contribution-store.ts`](../web/local/src/stores/contribution-store.ts#L17) and [the existing credit policy](018-browser-volunteer-search-website.md#L551).

**Goal:** Keep current lifetime contribution totals on the canonical account record and increment or decrement them as qualifying work is accepted or corrected. Do not create a separate row for each award.

**Proposed behavior:**

- After Q1 selects the canonical account principal, store exact lifetime search and validation totals on that account. Keep account IDs and totals private in public responses; public leaderboard output continues to use opted-in aliases.
- Apply a credit only after winner replay and the assigned assurance policy succeed. The amount and weight remain server-assigned and versioned as described in Proposal 018; this proposal changes persistence, not what qualifies for credit.
- Update the account total and the source work record's current credit state in one transaction. The source record must hold enough information to make retries idempotent and corrections reversible exactly once. Do not add a separate award-event table.
- Preserve the existing lifetime and last-30-days leaderboard behavior with bounded daily aggregate rows keyed by account and date. These rows hold daily sums, not individual award/evidence events, and can be expired after they leave the rolling window.
- Delete historical guest-owned contribution data under Improvement 5 and Q6; do not migrate guest totals to accounts. Do not introduce guest aggregates for new work.
- Preserve source submission, replay, and assurance evidence in their existing work records. Those records explain the current contribution state; the account totals are the fast read model.

**Storage outline:** Add lifetime search and validation aggregate fields to the canonical account table and bounded daily aggregate rows for rolling totals. Retire `contribution_ledger` and `contribution_pending` after all accepted work states can be represented by source-work credit state and totals. If the current schema requires pending evidence to survive an assurance decision, keep that evidence on its existing submission/work record rather than copying each award candidate into a new event ledger. Historical guest-owned totals are reconciled as part of Improvement 5; do not create a continuing guest aggregate store.

**Migration and reconciliation outline:**

1. Before migration, group existing ledger entries by contributor and category, summing signed award and adjustment amounts into lifetime totals.
2. Build daily sums for the active last-30-day window. Delete guest-owned contribution entries and totals under Improvement 5 and Q6; do not migrate them to accounts.
3. Compare the derived totals with current public snapshots and inspect any discrepancy before switching reads to account aggregates.
4. Add account aggregate fields and daily aggregate storage, then backfill in bounded batches while the ledger remains available for comparison.
5. Route future credit state changes through one transaction that updates both the source work record and the relevant aggregate.
6. After reconciliation and restart checks, retire the ledger and pending-event tables. Do not delete them until the migration has a verified backup and the aggregate totals match.

**Acceptance criteria:**

- A qualifying work unit increments its contributor's aggregate exactly once, even when receipt, replay, or award processing is retried.
- Splitting or resubmitting work cannot multiply credit for the same stable credit unit.
- A correction can reverse or change the current aggregate once, with the source work and assurance records identifying its reason.
- Historical guest contribution entries and totals are deleted without migration, and no new guest contribution totals are created.
- Lifetime totals are available from the account aggregate, and last-30-day totals come from bounded daily sums rather than a scan of award events.
- There is no per-award ledger row written for newly credited work.
- Aggregates remain consistent after restart and can be reconciled against source work state.

### Improvement 5 — Remove guest identities and make accounts the direct owners

**Implementation status:** Implemented. New runs and contributions use account IDs directly; guest principals, sessions, API paths, memberships, claims, and identity links are removed. Startup deletes legacy guest-owned run trees and contribution rows without migration under Q6, while preserving Better Auth users/sessions and independent OAuth state/PKCE/nonce/replay protections.

**Problem today:** The previous schema created a `guests` row and browser `guest_sessions` before authentication. Runs, contribution identities, and membership tables referred to those guest IDs, and OAuth attempts carried optional guest bindings. The product requires an account before user-specific work begins, so these guest structures were unnecessary. OAuth attempts now retain only the independent state, provider, origin, PKCE verifier, nonce, expiry, and consumed state needed for secure sign-in.

**Goal:** Require authentication before any user-specific work begins and use the canonical account ID directly wherever the database currently uses a guest identity. Do not create a separate persistent guest principal or guest session cookie.

**Implemented behavior:**

- Complete account sign-in or creation first. Only after authentication succeeds may a client reserve a candidate range or create account-owned work.
- Store `account_id` as the direct owner on runs and any other user-owned work records. Use the account identity directly for contribution aggregation and access checks.
- Remove guest-session creation and lookup from the browser/API flow. Keep OAuth state, origin validation, PKCE, nonce, expiry, and single-use callback protection independent of any guest binding.
- Do not create guest membership/claim rows to connect a temporary identity to an account. Account linking between providers remains governed by Improvement 1.
- Delete guest-owned records under Q6 before retiring guest tables. Do not migrate guest ownership or contribution history to accounts.

**Storage changes:** Delete guest-owned rows and remove `guests`, `guest_sessions`, guest-to-account claim/membership tables, and guest identity-link rows without migrating their data. For future account-owned work, use direct account references where ownership is needed. Remove guest-only API port methods and cookie handling. Do not conflate the guest identity tables with short-lived OAuth login-attempt state, which remains necessary for secure sign-in.

**Startup removal (no guest-data migration):**

1. Inventory guest references, including run ownership, contribution identities, pending work, OAuth attempts, memberships, and foreign keys.
2. Delete guest identities and all dependent guest-owned rows; do not infer or backfill account ownership.
3. Remove guest tables, guest-only columns and foreign keys, API methods, and cookie handling. Preserve independent OAuth login-attempt state required for secure sign-in.
4. Ensure new work requires authentication and stores its account owner directly.
5. Verify sign-in and OAuth callback security work without guest cookies, and that users cannot reserve work until authenticated.

**Acceptance criteria:**

- A new browser session creates no guest database record or guest-session cookie.
- A user can complete supported sign-in/sign-up without a guest identity, while OAuth state, origin, PKCE, nonce, expiry, and replay protections continue to work.
- Unauthenticated clients cannot reserve ranges or access account-owned work.
- Every new run and contribution record is attributable directly to an account ID.
- Existing guest-owned records and dependent history are deleted without migration under Q6.
- No runtime path depends on guest tables or guest membership lookups after migration.

### Improvement 6 — Clean up finished jobs while retaining compact validated history

**Implementation status:** Partially implemented. Candidate validation persists ingestion completion and terminal cleanup eligibility, then clears raw findings through an atomic, retry-safe operation that can process a bounded batch after restart. It does not yet delete completed operational job rows, receipts, or dependent payload rows. [Proposal 033](033-validation-evidence-cleanup.md) now specifies preserving a compact range-level decision and required account/credit provenance, deleting those completed operational rows, and running the cleanup automatically. The worker and row-deletion path remain unimplemented.

**Problem today:** A submitted job remains in `jobs` with `state = 'submitted'`. Its full client result remains in `submission_receipts.result_json`, and ingestion adds `reported_intervals` and replay links. There is no retention cleanup for completed jobs or their raw receipts. These records support processing, account/campaign range history, contribution attribution, and validated-winner listings, so deleting only the `jobs` row would break existing reads and foreign-key relationships. See [`local-service.ts`](../web/local/src/server/local-service.ts#L255) and [`winner-read-store.ts`](../web/local/src/stores/winner-read-store.ts#L55).

**Goal:** Remove per-job operational records and bulky raw client results once a range is fully processed, while keeping compact range summaries and the provenance needed for account contribution totals, account/campaign range history, and validated-winner records.

**Definition of finished (derived from Q5):** A job is eligible for raw-data cleanup only after its receipt has been ingested, its individual validation outcome is terminal, the range's pair validation and any tie-break or review are settled, contribution decisions are complete, and no ingestion, replay, tie-break, review, or outbox work still depends on raw job or receipt rows. `awaiting_replay`, `replay_assigned`, an assigned tie-break, and `needs_review` are not cleanup-terminal. An `expired` job has no valid result payload to retain, but the range remains active until its replacement replay and adjudication are complete. Accepted jobs retain compact verification-group and current-credit state. A submitted result alone is not finished.

**Proposed behavior:**

- Keep active and expired-but-reassignable leases in the operational tables until they are submitted or returned and cannot accept a valid result under the current lease generation. Retain submitted jobs and their receipts while Q5 pair validation, a replacement replay, a tie-break, or review is pending. An expired job's lease data may be cleaned according to policy, but its range must remain pending.
- Track a cleanup-eligible timestamp or equivalent terminal state only after all dependent processing is complete. Cleanup must be idempotent and safe to resume after interruption.
- Before deleting a job, receipt, lease request, and per-range report payload, preserve a compact validated-range summary with campaign/range identity, accepted account attribution and credit amounts, terminal range decision, result counts and scores, evaluator/semantics version, and only the assurance provenance needed by product history and audit. Do not retain full operational job rows as the history store.
- Preserve candidate-level replay decisions and the minimum provenance required by validated-winner and contribution views. Decouple those records from foreign keys to raw job/receipt rows before purging those rows.
- Retain aggregate account contribution totals and required bounded daily totals independently of job retention. Cleanup must not decrement or duplicate credits; retained source-work credit state must still support Q5's idempotent accounting and any permitted correction.
- Keep failed-pair and rejected-job evidence for a defined bounded period if needed for tie-break, review, or abuse investigation, then expire it under the same explicit policy; never purge while it can affect a credit or winner decision.

**Migration and implementation outline:**

1. Inventory every read path that joins `jobs`, `submission_receipts`, `reported_intervals`, and replay claims, including run evidence, contribution attribution, and public/personal winner reads.
2. Define the minimal retained range summary and winner provenance, and update all read paths to use it without raw job rows.
3. Add a durable terminal/cleanup marker and bounded, batched cleanup operation. Delete dependent raw data only after the eligibility checks pass; periodic scheduling is a separate operational decision.
4. Retain a content hash and compact status summary where needed to reject duplicate or late submissions after the raw receipt has been removed.
5. Verify cleanup is retry-safe, preserves account totals and published winner provenance, and cannot remove work still pending ingestion or assurance.
6. Set and document retention periods for any remaining raw or disputed evidence; monitor database growth and cleanup lag.

**Acceptance criteria:**

- All jobs and required receipts remain available while Q5 pair validation, ingestion, third-job tie-break, or review is pending.
- Cleanup eligibility follows Q5's job and credit states; a job is not considered finished merely because it was submitted or passed preliminary validation.
- After all dependent work is terminal and ingestion is durably complete, the cleanup operation preserves the compact range summary and deletes completed job, receipt, and dependent operational payload rows. Scheduling that operation remains outstanding.
- Compact pair/tie-break outcomes, current credited state, account/campaign range history, account attribution, contribution totals, and validated-winner provenance remain available after cleanup.
- Late, duplicate, or stale submissions cannot recreate credit or overwrite a cleaned result.
- Cleanup works in bounded batches, survives restart, and can be retried without data loss or duplicate effects. Completed operational job rows are removed; compact range history remains.
- Database usage from completed job payloads is bounded once a caller runs the cleanup operation; periodic cleanup and its latency remain to be decided under Proposal 033.

### Improvement 7 — Expire lease-request idempotency records

**Implementation status:** Implemented in the local runtime and API. Valid request retries return the original assignment. On submission or lease expiry, the full request row is replaced with a compact tombstone; a bounded maintenance pass deletes tombstones 24 hours after the original lease expiry. Expired ranges are requeued immediately and are never blocked by tombstone retention.

**Problem today:** `lease_requests` stores one row for each `(account_id, request_id)`, including a job reference and the original lease generation, token, and expiry. A valid retry returns the original assignment; a stale retry must not allocate another range within the supported retry window. Expired work is returned to the queue immediately, independently of request-record cleanup. See the [`lease_requests` schema](../web/local/src/server/local-service.ts#L258) and retry handling.

**Goal:** Bound storage used by expired request idempotency records while preserving stable retry behavior for a documented period after lease expiry.

**Proposed behavior:**

- Once the original lease expiry has passed, immediately return that exact range to the queue for a fresh assignment and exclude the expired job from active-work computations. The request ID remains stale for idempotency purposes.
- Keep a full request row while its lease is active. After submission or expiry, remove its job reference and lease token and retain a compact tombstone through 24 hours after the original lease expiry. A repeated ID during this period returns a non-allocating `waiting` outcome across client sessions. The tombstone never blocks range requeue or allocation with a fresh request ID.
- Delete tombstones whose retry window has ended in bounded maintenance batches. Clients must use a fresh request ID for each new logical lease request and must not retry an expired ID after the 24-hour window.
- Expiry processing immediately requeues the same range and excludes the expired job from active-work computations, regardless of tombstone state.
- Make cleanup transactional and retryable; it must not change job state, return a range twice, or advance the campaign cursor.

**Migration and implementation outline:**

1. Publish the 24-hour retry window in the API contract, including expected offline clients and network recovery behavior.
2. Replace terminal full request rows with compact tombstones that preserve request-key uniqueness during the window without retaining lease tokens.
3. Run bounded tombstone cleanup alongside periodic expired-lease maintenance.
4. Update allocation to distinguish a fresh request ID from a tombstone hit, returning `waiting` for a retry within the window.
5. Verify cleanup and allocation transactions under concurrent retries and lease expiry; confirm expiry requeues immediately, an expired request cannot cause a duplicate assignment within 24 hours, and the tombstone does not block a fresh request.

**Acceptance criteria:**

- Full `lease_requests` rows are removed on submission or expiry; compact tombstones are deleted in bounded batches 24 hours after lease expiry.
- A retry using the same request ID from any session for the account within 24 hours after the lease expiry does not allocate a second job.
- A request whose lease remains valid continues to return its original assignment.
- Cleanup is bounded, safe across restart, and does not return or allocate candidate ranges itself.
- Clients have a documented rule for request ID reuse and retry behavior after the tombstone window.

### Improvement 8 — Remove persistent runs and assign ranges directly to accounts

**Implementation status:** Implemented in the local runtime and API: persistent `runs`/`run_lifecycle` storage and APIs are removed; jobs and requests are account-owned; client run configuration remains local. Improvement 7 uses account-scoped request IDs with compact 24-hour tombstones.

**Problem today:** Persistent run tables duplicated the account, campaign, and lease ownership already represented by jobs and request records. The run-level candidate allowance, counters, stop conditions, and lifecycle state were also server-side records even though clients process ranges sequentially.

**Goal:** Do not persist a server-side run entity. Treat a run as a client-side session/configuration and make each candidate-range job directly owned by an account and campaign.

**Proposed behavior:**

- Replace run creation and run-scoped lease requests with an account-authenticated request for one candidate range at a time. The server selects the next available range and creates a job directly associated with the account and campaign. Request IDs are unique per account, not per client session.
- Enforce concurrent assignment and candidate limits across all sessions for an account by deriving current usage from its active jobs; do not store run allowances or allocated/outstanding/submitted counters. On expiry, immediately requeue the same range for a fresh assignment and exclude the expired job from active-work computations.
- Keep sequential processing preferences, local stop conditions, and client display progress in the client. The server remains authoritative for campaign availability, account caps, lease validity, and accepted submissions.
- Provide account/campaign status queries derived from active jobs, submitted jobs, and retained compact validated-range summaries; do not persist per-run candidate allowances, counters, stop conditions, or lifecycle rows. Keep client stop conditions and sequential request configuration local.
- Use Improvement 6's compact range summaries for retained history, keyed by account and campaign rather than by a persistent run.

**Storage outline:** Remove `runs` and `run_lifecycle`. Add direct `account_id` ownership to `jobs`; replace `run_id` references in `lease_requests`, receipts/evidence access paths, and related tables with the smallest account/campaign/range identifiers needed. Enforce unique `(account_id, request_id)` while a request and its tombstone are retained. Retire run-specific lifecycle counters and indexes. Provider identities remain linked to the canonical account under Improvement 1; this is separate from assignment ownership.

**Migration and implementation outline:**

1. Inventory every run-scoped API, lifecycle transition, foreign key, query, index, and client-visible response.
2. Delete guest-owned runs and related guest data under Improvement 5 and Q6; do not migrate them to accounts. Retain account-owned run data only where it already has explicit account ownership.
3. Add direct account ownership and derive account-wide outstanding-assignment usage from jobs; backfill existing jobs and range summaries only where ownership is proven.
4. Replace run creation/status/pause/resume/stop routes and client calls with account-scoped candidate-range operations. Keep lease and account-limit enforcement server-side.
5. Update result acceptance, account-scoped idempotency/tombstones, evidence, winner attribution, and cleanup to operate without `run_id` joins.
6. Verify candidate ranges remain uniquely assigned or safely returned, limits apply across all of an account's client sessions, and restart recovery works before retiring the old tables.

**Acceptance criteria:**

- New allocation and result records require an authenticated account and do not create or reference a run ID.
- An account's outstanding range limit applies across browsers and client sessions, not separately per former run.
- A client can process multiple ranges sequentially without a persistent server-side run record.
- Account/campaign progress and validated-range history can be read without querying `runs` or `run_lifecycle`.
- Guest-owned run data is deleted without migration under Q6; account-owned data is retained only where it already has explicit account ownership.
- No runtime or recovery path depends on `runs` or `run_lifecycle` after migration.

## How to add future improvements

Add each additional database concern as a numbered improvement in the register, with its current behavior, desired outcome, relationships/constraints involved, migration implications, and acceptance criteria. Keep decisions that affect safety, data ownership, or compatibility in the Open questions section above, and update the current improvement count.

## Out of scope

- Implementing this schema or changing the running database.
- Automatically merging duplicate accounts.
- Adding providers beyond those already supported by the application.
- Supporting unauthenticated guest-owned work.
- Changing campaign, candidate-range, lease, replay, or contribution semantics unless a later improvement explicitly covers them.
