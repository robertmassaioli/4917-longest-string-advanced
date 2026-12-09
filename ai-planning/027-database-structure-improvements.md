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

**Resolution: Accepted — Recommendation A.** Provider linking will require an authenticated session and an explicit action, with a fresh provider authorization flow. If the provider identity is already linked to another account, normal linking stops and offers the explicit account-merge flow in Q3; the accounts must never merge silently. This decision is recorded for future implementation; provider-linking behavior is not implemented yet.

### Q3. What should happen to existing accounts that a person wants to combine?

**Why it matters:** Adding a second login method to one account is different from merging two already-created application accounts. A migration must not silently combine sessions, contribution records, guest memberships, or audit history.

**Worked example:** A user has an existing Google account with past contribution history and an email account created later. If the user signs into one and links an identity that is already attached to the other, the implementation needs to preserve ownership and explain whether historical data moves.

**Options:**

- **A — Support identity linking only; handle existing duplicate accounts through a separate reviewed recovery/merge flow:** Keeps this proposal bounded and avoids silent data movement, but may require support when a user has already created duplicates.
- **B — Build a self-serve account merge flow in this proposal:** Resolves duplicates in-product, but adds ownership proofs, conflict rules, audit requirements, and migration complexity.
- **C — Never merge accounts:** Simple to enforce, but leaves duplicate accounts and histories permanently separate.

**Recommendation: A — Support identity linking only, with a separate reviewed recovery/merge flow for existing duplicates.** It delivers multiple sign-in methods without making account merging an implicit side effect. The merge policy remains a separate design decision before any merge tooling is built.

**Resolution: Accepted — Option B, with automatic self-serve consolidation after explicit confirmation.** A person must be signed in to one account, re-authenticate the identity attached to the other account, review the accounts being combined, and confirm the merge. After confirmation, the signed-in account remains the surviving account and the system performs the merge without a support review. All login identities and account-owned contribution history move to that account; accepted contributions, winning results, processed-range/run counts, and other numerical totals are combined so the public leaderboard shows one contributor row with the combined results. Keep the surviving account's account ID, RoboHash UUID, and alias when it has one; if it has no alias, the user may retain the other account's alias if it is still available. Release any non-retained alias. This is an accepted design decision only; account merging is not implemented yet.

### Q4. How should the system compare aliases when enforcing global uniqueness?

**Why it matters:** A uniqueness constraint needs one stable comparison rule. If `Ada` and `ada` are treated as distinct, users may see duplicate-looking names even though the database technically considers them different.

**Worked example:** An existing account uses `Ada`. Another user tries to claim `ada`. With exact-string uniqueness the second claim succeeds; with normalized case-insensitive uniqueness it is rejected consistently.

**Options:**

- **A — Compare exact stored strings:** Simple and preserves current spelling exactly, but allows aliases that differ only by capitalization or Unicode normalization to coexist.
- **B — Compare a normalized key:** Keep the chosen display spelling, but enforce uniqueness on a server-generated key made from trimmed NFKC-normalized, locale-independent lowercase text. This is more predictable for users but needs explicit normalization and migration handling.

**Recommendation: B — Compare a normalized key.** It makes global uniqueness match what users generally perceive as the same alias. The tradeoff is that the normalization rule becomes part of the stored-data contract and must be versioned carefully if it changes.

**Resolution: Accepted and implemented — Recommendation B.** Preserve the user's display spelling and enforce global uniqueness on a server-generated key made from trimmed NFKC-normalized, locale-independent lowercase text. The signed-in account page lets users set or change an alias, opt in to displaying it, and receives a clear conflict message directing them to choose another alias. The key normalization remains a stored-data contract and must be versioned if its rules change.

### Q5. How should job validation and contribution credit work without an award ledger?

**Why it matters:** The existing design calls for auditable ledger adjustments when credited work is later rejected or disputed. Moving totals onto account records removes the event history that currently explains each increment, so the system still needs a way to avoid duplicate increments or reversals and show why the current total changed. In particular, a replay means the candidate range has not yet been fully validated: neither job should be accepted or credited until both independent jobs pass. Q7 depends on this lifecycle: it must define which job state makes raw evidence eligible for cleanup and what compact state must remain to support a later correction.

**Worked example:** A client submits a result for candidate range R. The first job passes preliminary checks and the server assigns a second independent job for R to a different account. Neither job is accepted or credited until both results are validated. If both pass and agree, both become accepted and each job's contribution is credited once. If either fails or their results disagree, neither is credited; the server assigns one third independent verification job to an account distinct from the first two. If two of the three jobs produce the same valid result, accept and credit those two. If no two valid results agree, leave the range uncredited and send it to review. Every completed job can then be cleaned up according to Q7, while compact adjudication and credit state remains.

**Required job and credit state transition:**

1. **`assigned`:** A job is issued to a client for a candidate range. The job has an active lease and cannot receive credit.
2. **`submitted`:** The client returns its result. The submission becomes immutable evidence for validation; submission alone is not acceptance.
3. **`validating`:** The server checks submission format, range ownership, and required result constraints against the applicable evaluator version.
4. **`passed` or `failed`:** Validation gives each submitted job an individual terminal outcome. A failed job is not credited. A passing job is only a valid result; it is not accepted or credited until the range-level decision chooses it.
5. **`awaiting_replay` → `replay_assigned`:** After the first job passes, the range awaits a second independent job assigned to a different account. The second job has its own `assigned` → `submitted` → `validating` → `passed`/`failed` lifecycle. Neither job is accepted while pair validation is pending.
6. **`expired` → replacement `replay_assigned`:** If the replay's lease expires before a valid submission, that replay job becomes `expired`; this is a scheduling outcome, not a failed validation or a trust vote. The range stays `awaiting_replay`, and the server assigns a replacement replay to a third distinct account. If another replay lease expires before submission, mark that job `expired` and reassign to another unused account under the same rule. Expired attempts do not count among the validated results.
7. **Range adjudication and job disposition:** Compare submitted results from distinct accounts under the same evaluator version. If the first two valid results pass and produce the same canonical result, the range is `accepted`. If either fails or they disagree, assign one additional verification result to another distinct account; expired assignments are replaced until a valid result is returned. Among three completed validation results, accept only if at least two pass and produce the same result. The matching jobs become `accepted` and their contributions are applied atomically, once per job; a failed job or valid outlier becomes `rejected` and receives no credit. If there is no two-result agreement, the range becomes `needs_review` and remains uncredited until review. Distinct accounts reduce the effect of one bad job but do not prevent two colluding account holders from agreeing on an incorrect result.
8. **`cleanup_eligible` → cleaned:** After the job's outcome is terminal and the range adjudication is settled, mark bulky operational payloads eligible for cleanup under Q7's retention and dependency rules. Do not clean evidence needed by an assigned replay/tie-break or unresolved review. Preserve compact job outcomes, the range adjudication, and source-work credit state so cleanup cannot duplicate credit and any permitted later correction remains explainable.

**Options:**

- **A — Keep current credit state on the source work record:** Store the applied amount/category and whether it is currently credited on the job or accepted report. Update account totals in the same transaction as that state transition. Corrections reverse the current amount once, using the source record and assurance evidence for explanation. This avoids a separate ledger but does not preserve a complete history of every intermediate total.
- **B — Retain a compact adjustment ledger:** Store aggregate totals on accounts but keep one event row per correction. This preserves correction history, but retains a growing event table and part of the storage cost the proposal aims to remove.
- **C — Never change credited totals after award:** Keeps writes simple, but leaves incorrect totals in place when later evidence invalidates work.

**Recommendation: A — Keep current credit state on the source work record.** The source job and its independent validations identify the work and assurance outcome. A job remains provisional while replay or a tie-break is pending. Credit is applied only after two jobs from distinct accounts pass for the same candidate range and agree; a failed pair gets one third verification from another account, and unresolved disagreement goes to review without credit. This tolerates one faulty job but does not prevent collusion. Apply accepted jobs' credits atomically and once per job. Cleanup follows Q7 and preserves compact adjudication and current-credit state. A transactional credited-state transition can prevent duplicate increments and reversals without retaining a separate award history. The tradeoff is that account totals cannot be reconstructed from a historical sequence of award events alone.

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

**Why it matters:** This decision depends on Q5's job lifecycle and credit transitions. A job awaiting its independent replay, a third-job tie-break, or unresolved review is not cleanup-terminal. Q7 must use Q5's pair-validation and trust-resolution outcomes to decide when raw job data can be removed and which compact adjudication and credit state must remain. Jobs, submission receipts, reported intervals, and winner replay claims are also connected by foreign keys and support run history and validated-winner provenance.

**Worked example:** Job J1 for range R passes validation and waits for replay job J2. If J2's lease expires before submission, J2 becomes `expired` and the server assigns replacement job J3 to a third account; J2 is not counted as a failed result. If J1 and J3 pass and agree, both are accepted and credited once. If their valid results disagree, a further distinct account verifies the range. If no two of three completed results agree, the range remains uncredited in review. Cleanup may remove bulky receipts after adjudication is terminal, while retaining compact job states, the range decision, credit state, and provenance.

**Q5 dependency:** Define cleanup eligibility for each Q5 state, not only for a job row in isolation. In particular, `awaiting_replay`, `replay_assigned`, an assigned tie-break, and `needs_review` are not cleanup-terminal. An `expired` job may have no submission payload, but its range is still pending until a replacement replay or other adjudication work is complete. A job with a terminal individual outcome may lose bulky raw payloads only when no remaining pair/tie-break/review decision depends on them and the compact adjudication and current-credit state remains.

**Options:**

- **A — Purge operational job and raw receipt data only after Q5's job state is cleanup-terminal, retaining compact state and winner provenance:** Minimizes long-term storage while preserving the facts needed for contribution totals, run history, winner listings, and later explanations or corrections. Requires moving those read paths off raw job/receipt rows before deleting them and retaining each accepted job's adjudication and current-credit state.
- **B — Retain all job and receipt rows indefinitely:** Simplest for audit and history, but database usage grows with every processed range.
- **C — Delete all job-linked evidence as soon as validation completes:** Saves the most space, but breaks run history and removes the provenance needed to explain credited work and validated winners.

**Recommendation: A — Purge operational records only after the Q5 state is cleanup-terminal and retain compact summaries.** Q5 determines when pair validation, any third-job tie-break, and review have concluded. The retained summary should preserve each job's range and verification-group identity, terminal validation outcome, current credited amount/category/state, account attribution, account/campaign range history, and validated-winner provenance. Raw worker payloads and lease credentials should not be retained indefinitely, but must remain while ingestion, replay, tie-break, or review work depends on them.

### Q8. How long should expired lease-request idempotency records remain?

**Why it matters:** A `lease_requests` row lets a retry with the same `(run_id, request_id)` receive the original assignment or a waiting response after that assignment expires. Deleting the row immediately means a delayed retry with the same ID could be interpreted as a new request and allocate another range.

**Worked example:** The server grants request `R`, but the response is lost. The lease expires and the range is returned. If cleanup deletes R and the client retries it later, the server no longer knows it is a retry and could grant a different range.

**Options:**

- **A — Keep a compact idempotency tombstone through a documented retry grace period:** Delete the full lease-request row after expiry and the grace period, but retain the account/request key and terminal outcome until that period ends. Afterward the client must use a new request ID for a new request. This bounds storage while preserving safe retries within a published window.
- **B — Retain every request row indefinitely:** Prevents reuse of old request IDs, but leaves one row per lease request indefinitely.
- **C — Delete rows immediately at lease expiry:** Minimizes storage, but makes a late retry indistinguishable from a new request.

**Recommendation: A — Use a bounded retry window with a compact tombstone.** Define the grace period as part of the API contract, keep enough state to return a stable expired outcome during that window, and require new IDs for new logical requests. Expire the tombstone after the window.

### Q9. What should replace persistent run-level state?

**Why it matters:** The current server groups assignments under a `run_id`, with candidate allowance, state, stop condition, expiry, and outstanding counters split between `runs` and `run_lifecycle`. If a run is only a client-side session for asking for and processing candidate ranges, this grouping duplicates information that can be represented by each account-owned assignment and account-level limits.

**Worked example:** An account processes three candidate ranges sequentially, pauses the browser, then returns later. With run tables, those ranges and counters are grouped under a persistent run. Without runs, each range is owned directly by the account and campaign; the browser can resume from its client-side configuration while the server reports that account's assigned ranges and outstanding leases.

**Options:**

- **A — Remove persistent runs:** Keep UI configuration and sequential processing state in the client. Store each job/range directly against its account and campaign, and enforce server-side outstanding-work limits per account. This matches the account-and-range ownership model, but removes persistent server-side run grouping and requires replacing run-scoped APIs.
- **B — Keep `runs` as durable batches:** Preserves server-side stop conditions, counters, and history grouping, but retains a parent record that is not needed to identify the account or candidate range.
- **C — Keep only `run_lifecycle` and remove `runs`:** Reduces one table, but leaves a run identity and its lifecycle state as a server-side concept.

**Recommendation: A — Remove persistent runs.** Treat a run as a client-side processing session, not a database entity. The server should authorize and account for each candidate-range assignment directly against the signed-in account, while enforcing safety limits from account-level and assignment-level state.

## Status and metadata

**Status:** In progress — 1 recommendation implemented, 1 partially implemented, 6 not implemented<br>
**Created:** 2026-12-08<br>
**Current improvement count:** 8

## Summary

This proposal is a running register of database-structure improvements and their implementation status. Improvement 1 is partially implemented: provider identities are separated from canonical account rows and the duplicate `app_accounts` principal is migrated, but an authenticated provider-link flow is not implemented. Improvement 2 is implemented with a normalized unique alias key and safe collision handling during migration. Improvements 3–8 remain proposed: computed certified suffix skips, account contribution aggregates instead of an award ledger, removal of guest identities, cleanup of finished jobs, expiry of lease-request idempotency records, and removal of persistent runs. Q6 is decided: guest-owned data will be deleted without migration because the service has not launched in production.

The current database inventory is documented in [`notes/database-structure.md`](notes/database-structure.md). Each improvement below records whether its recommendation is implemented, partially implemented, or still proposed; a status only changes to implemented when its acceptance criteria are met.

## Improvement register

### Improvement 1 — Separate application accounts from provider identities

**Implementation status:** Partially implemented. `accounts` is the canonical principal, `account_identities` stores provider tuples separately, startup migration moves legacy provider rows and Better Auth mappings onto that principal, and `app_accounts` is retired by the migration ([`account-store.ts`](../web/local/src/auth/account-store.ts#L16), [`canonical-account migration`](../web/local/src/auth/account-store.ts#L92)). However, sign-in still creates a new account for an unrecognized provider identity; there is no authenticated explicit provider-link flow. Therefore the recommendation is not complete until identity linking and its acceptance criteria are implemented.

**Problem today:** The OAuth `accounts` table stores `provider`, `issuer`, and `subject` on the account row. Its `account_id` is the primary key, so an account row represents one provider identity. `AccountService.signIn` looks up the exact provider identity and creates a new account ID when it is not found. As a result, signing in with another provider can create a second application account instead of another login method for the first one.

The database also has an `app_accounts` table used by Better Auth mappings. The current schema therefore has two account-shaped tables with different authentication paths. See [`account-store.ts`](../web/local/src/auth/account-store.ts#L17) and [`account.ts`](../shared/account.ts#L4).

**Goal:** Represent a stable application account separately from the authentication identities that can access it. A person can add or remove supported login identities without changing the account ID that owns their sessions, guest memberships, and contribution history.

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

**Linking behavior:** A signed-in user explicitly starts a link flow, authenticates with the provider being added, and the server attaches the validated provider subject to the current account. Do not auto-link or merge accounts based only on matching email addresses. If the identity is already attached to another account, stop and use the recovery/merge policy from Q3.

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

**Implementation status:** Proposed; not implemented. The allocation path still writes rows to `certified_suffix_ranges` ([`local-service.ts`](../web/local/src/server/local-service.ts#L803)).

**Problem today:** When candidate allocation reaches a suffix range covered by a checked halt proof, the server inserts a row into `certified_suffix_ranges` and advances the campaign cursor. The row stores the range bounds, representative candidate, candidate count, proof ID, outcome, score, and timestamp. The allocation path does not read these rows later; the skip decision is recomputed from the campaign cursor and the generalizer. The table therefore adds one persistent row for each range skipped without participating in allocation or recovery. See [`local-service.ts`](../web/local/src/server/local-service.ts#L803) and [`certified-suffix-generalizer.ts`](../coordinator/core/certified-suffix-generalizer.ts#L15).

**Goal:** Keep only the state needed to resume allocation and recover work. Do not persist one certificate row per deterministically skipped range.

**Proposed behavior:**

- Keep a durable campaign cursor (`campaigns.next_id`) that identifies the next candidate position to consider. Advance it past a certified range in the same transaction that evaluates and accepts the certificate.
- On allocation, run the checked generalizer at that cursor. If the current range matches a supported proof, advance the cursor to the end of the range and continue. If it does not match, allocate ordinary work from that position.
- Keep assigned ranges in `jobs`; use the existing lease state to identify work in progress and the return/ready-range records to recover expired or stopped work.
- Remove `certified_suffix_ranges` after confirming no runtime, reporting, backup, or operational workflow depends on its historical rows. If proof audit history becomes necessary, add an explicit bounded or exportable audit mechanism rather than making per-range rows part of candidate allocation state.

**Storage invariant:** The campaign cursor and current/recoverable assignment records are sufficient to resume deterministic candidate allocation. A certified range is skipped because the checked rule applies at the cursor, not because a prior certificate row exists. Cursor updates must remain transactional with allocation so a crash cannot cause an assigned or skipped range to be lost or processed twice.

**Migration outline:**

1. Confirm with a repository-wide query and operational review that `certified_suffix_ranges` is not consumed by a report, audit, or restore path.
2. Verify existing `campaigns.next_id` values already point beyond every certified range recorded for that campaign.
3. Preserve a read-only export only if historical certificate records are required for audit; otherwise retire the table through an additive forward migration after any required backup.
4. Remove the per-range insert and retain the generalizer and transactional cursor advance.
5. Verify that restart, concurrent allocation, and unsupported-range fallback all continue from the durable campaign cursor while active and returned assignments remain recoverable.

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

**Implementation status:** Proposed; not implemented. The runtime still creates and reads `guests` and `guest_sessions`, and guest ownership/membership tables remain ([`local-service.ts`](../web/local/src/server/local-service.ts#L237), [`account-store.ts`](../web/local/src/auth/account-store.ts#L35)).

**Problem today:** The database creates a `guests` row and browser `guest_sessions` before authentication. Runs refer to a `guest_id`, and guest membership/claim tables later connect that identity to an account. OAuth login attempts may also retain a guest ID and guest-session token hash so the pre-login browser identity can be associated with the resulting account. This structure supports guest-owned activity before sign-in, but the product requires an account before a candidate range can be reserved. The OAuth binding permits the guest fields to be null, so they are not intrinsically required to authenticate. See [`guests` and related tables](notes/database-structure.md#L80) and [`http-api.ts`](../web/local/src/server/http-api.ts#L364).

**Goal:** Require authentication before any user-specific work begins and use the canonical account ID directly wherever the database currently uses a guest identity. Do not create a separate persistent guest principal or guest session cookie.

**Proposed behavior:**

- Complete account sign-in or creation first. Only after authentication succeeds may a client reserve a candidate range or create account-owned work.
- Store `account_id` as the direct owner on runs and any other user-owned work records. Use the account identity directly for contribution aggregation and access checks.
- Remove guest-session creation and lookup from the browser/API flow. Keep OAuth state, origin validation, PKCE, nonce, expiry, and single-use callback protection independent of any guest binding.
- Do not create guest membership/claim rows to connect a temporary identity to an account. Account linking between providers remains governed by Improvement 1.
- Delete guest-owned records under Q6 before retiring guest tables. Do not migrate guest ownership or contribution history to accounts.

**Storage outline:** Delete guest-owned rows and remove `guests`, `guest_sessions`, guest-to-account claim/membership tables, and guest identity-link rows without migrating their data. For future account-owned work, use direct account references where ownership is needed. Remove guest-only API port methods and cookie handling. Do not conflate the guest identity tables with short-lived OAuth login-attempt state, which remains necessary for secure sign-in.

**Removal outline (no guest-data migration):**

1. Inventory guest references, including run ownership, contribution identities, pending work, OAuth attempts, memberships, and foreign keys.
2. Delete guest identities and all dependent guest-owned rows; do not infer or backfill account ownership.
3. Remove guest tables, guest-only columns and foreign keys, API methods, and cookie handling. Preserve independent OAuth login-attempt state required for secure sign-in.
4. Ensure new work requires authentication and stores its account owner directly.
5. Verify sign-in and OAuth callback security work with no guest cookie, and that users cannot reserve work until authenticated.

**Acceptance criteria:**

- A new browser session creates no guest database record or guest-session cookie.
- A user can complete supported sign-in/sign-up without a guest identity, while OAuth state, origin, PKCE, nonce, expiry, and replay protections continue to work.
- Unauthenticated clients cannot reserve ranges or access account-owned work.
- Every new run and contribution record is attributable directly to an account ID.
- Existing guest-owned records and dependent history are deleted without migration under Q6.
- No runtime path depends on guest tables or guest membership lookups after migration.

### Improvement 6 — Clean up finished jobs while retaining compact validated history

**Implementation status:** Proposed; not implemented. Submitted jobs and their receipts remain in the operational schema; no terminal-job retention cleanup is currently implemented ([`local-service.ts`](../web/local/src/server/local-service.ts#L255)).

**Problem today:** A submitted job remains in `jobs` with `state = 'submitted'`. Its full client result remains in `submission_receipts.result_json`, and ingestion adds `reported_intervals` and replay links. There is no retention cleanup for completed jobs or their raw receipts. These records support processing, account/campaign range history, contribution attribution, and validated-winner listings, so deleting only the `jobs` row would break existing reads and foreign-key relationships. See [`local-service.ts`](../web/local/src/server/local-service.ts#L255) and [`winner-read-store.ts`](../web/local/src/stores/winner-read-store.ts#L55).

**Goal:** Remove per-job operational records and bulky raw client results once a range is fully processed, while keeping compact range summaries and the provenance needed for account contribution totals, account/campaign range history, and validated-winner records.

**Definition of finished (derived from Q5):** A job is eligible for raw-data cleanup only after its receipt has been ingested, its individual validation outcome is terminal, the range's pair validation and any tie-break or review are settled, contribution decisions are complete, and no ingestion, replay, tie-break, review, or outbox work still depends on raw job or receipt rows. `awaiting_replay`, `replay_assigned`, an assigned tie-break, and `needs_review` are not cleanup-terminal. An `expired` job has no valid result payload to retain, but the range remains active until its replacement replay and adjudication are complete. Accepted jobs retain compact verification-group and current-credit state. A submitted result alone is not finished.

**Proposed behavior:**

- Keep active and expired-but-reassignable leases in the operational tables until they are submitted or returned and cannot accept a valid result under the current lease generation. Retain submitted jobs and their receipts while Q5 pair validation, a replacement replay, a tie-break, or review is pending. An expired job's lease data may be cleaned according to policy, but its range must remain pending.
- Track a cleanup-eligible timestamp or equivalent terminal state only after all dependent processing is complete. Cleanup must be idempotent and safe to resume after interruption.
- Before deleting a job, receipt, lease request, and per-range report payload, preserve a compact validated-range summary with the campaign/account owner, range bounds, verification-group job identities, each job's terminal outcome and current credit state, result counts and scores, evaluator/semantics version, and assurance evidence references needed by product history, Q5 adjudication, and audit.
- Preserve candidate-level replay decisions and the minimum provenance required by validated-winner and contribution views. Decouple those records from foreign keys to raw job/receipt rows before purging those rows.
- Retain aggregate account contribution totals and required bounded daily totals independently of job retention. Cleanup must not decrement or duplicate credits; retained source-work credit state must still support Q5's idempotent accounting and any permitted correction.
- Keep failed-pair and rejected-job evidence for a defined bounded period if needed for tie-break, review, or abuse investigation, then expire it under the same explicit policy; never purge while it can affect a credit or winner decision.

**Migration and implementation outline:**

1. Inventory every read path that joins `jobs`, `submission_receipts`, `reported_intervals`, and replay claims, including run evidence, contribution attribution, and public/personal winner reads.
2. Define the minimal retained range summary and winner provenance, and update all read paths to use it without raw job rows.
3. Add a durable terminal/cleanup marker and a bounded, batched cleanup worker. Delete dependent rows in foreign-key-safe order only after the eligibility checks pass.
4. Retain a content hash and compact status summary where needed to reject duplicate or late submissions after the raw receipt has been removed.
5. Verify cleanup is retry-safe, preserves account totals and published winner provenance, and cannot remove work still pending ingestion or assurance.
6. Set and document retention periods for any remaining raw or disputed evidence; monitor database growth and cleanup lag.

**Acceptance criteria:**

- All jobs and required receipts remain available while Q5 pair validation, ingestion, third-job tie-break, or review is pending.
- Cleanup eligibility follows Q5's job and credit states; a job is not considered finished merely because it was submitted or passed preliminary validation.
- After all dependent work is terminal, raw job and receipt payload rows are removed according to the retention policy.
- Compact pair/tie-break outcomes, current credited state, account/campaign range history, account attribution, contribution totals, and validated-winner provenance remain available after cleanup.
- Late, duplicate, or stale submissions cannot recreate credit or overwrite a cleaned result.
- Cleanup works in bounded batches, survives restart, and can be retried without data loss or duplicate effects.
- Database usage from completed job payloads is bounded by the documented retention period rather than growing indefinitely.

### Improvement 7 — Expire lease-request idempotency records

**Implementation status:** Proposed; not implemented. `lease_requests` is created and used for retry handling, but there is no bounded tombstone or expiry cleanup worker ([`local-service.ts`](../web/local/src/server/local-service.ts#L316), [`local-service.ts`](../web/local/src/server/local-service.ts#L892)).

**Problem today:** `lease_requests` stores one row for each `(run_id, request_id)`, including a job reference and the original lease generation, token, and expiry. Allocation looks up that row to make a retry return the original assignment, or `waiting` if the request's lease is no longer valid. No service cleanup deletes expired `lease_requests` rows, so they accumulate for the lifetime of the database. Deleting them immediately would also allow an old retry to be treated as a new allocation. Under Improvement 8, the key becomes `(account_id, request_id)`. See the [`lease_requests` schema](../web/local/src/server/local-service.ts#L316) and [retry handling](../web/local/src/server/local-service.ts#L753).

**Goal:** Bound storage used by expired request idempotency records while preserving stable retry behavior for a documented period after lease expiry.

**Proposed behavior:**

- Once the original lease expiry has passed and the associated request can no longer return a valid assignment, mark the request as expired for idempotency purposes.
- Keep a compact tombstone containing the `(account_id, request_id)`, expiry time, and terminal outcome for a documented retry grace period. During that period, a repeated request ID returns the same expired/waiting outcome and cannot allocate another job.
- After the grace period, delete the tombstone in bounded batches. Document that clients must use a new request ID for each new logical lease request and must not retry an expired ID after the supported window.
- Do not remove a request record while its referenced job lease is still valid or while any request outcome is needed to safely complete an in-flight response.
- Make cleanup transactional and retryable; it must not change job state, return a range twice, or advance the campaign cursor.

**Migration and implementation outline:**

1. Choose and publish the maximum retry window, including expected offline clients and network recovery behavior.
2. Add a compact tombstone representation or equivalent status fields that preserve request-key uniqueness during that window without retaining lease tokens longer than necessary.
3. Add a bounded cleanup worker that selects expired requests older than the retry window and deletes their full rows/tombstones safely.
4. Update allocation to distinguish a fresh request ID from a tombstone hit, and reject or return the stored terminal outcome for a retry within the window.
5. Verify cleanup and allocation transactions under concurrent retries and lease expiry; confirm an expired request cannot cause a duplicate assignment within the supported retry window.

**Acceptance criteria:**

- Expired `lease_requests` rows are eventually removed or reduced to compact tombstones, rather than accumulating forever.
- A retry using the same request ID within the documented window does not allocate a second job.
- A request whose lease remains valid continues to return its original assignment.
- Cleanup is bounded, safe across restart, and does not return or allocate candidate ranges itself.
- Clients have a documented rule for request ID reuse and retry behavior after the tombstone window.

### Improvement 8 — Remove persistent runs and assign ranges directly to accounts

**Implementation status:** Proposed; not implemented. The schema and allocation paths still depend on `runs` and `run_lifecycle` ([`local-service.ts`](../web/local/src/server/local-service.ts#L246), [`local-service.ts`](../web/local/src/server/local-service.ts#L277)).

**Problem today:** Each run is stored as a server-side record with a guest owner, campaign, candidate allowance, allocated count, state, and creation time. A second `run_lifecycle` row stores stop condition, expiry, outstanding counters, and lifecycle state. Jobs and lease requests reference `run_id`, so the server persists a grouping layer around candidate-range assignments even though authenticated accounts are the durable owners and clients process ranges sequentially. See [`runs` and `run_lifecycle` definitions](../web/local/src/server/local-service.ts#L246) and [run creation](../web/local/src/server/local-service.ts#L560).

**Goal:** Do not persist a server-side run entity. Treat a run as a client-side session/configuration and make each candidate-range job directly owned by an account and campaign.

**Proposed behavior:**

- Replace run creation and run-scoped lease requests with an account-authenticated request for one candidate range at a time. The server selects the next available range and creates a job directly associated with the account and campaign.
- Enforce account-level concurrent assignment limits and candidate-range lease expiry from account-owned jobs. A run ID must not be needed for authorization, allocation, result acceptance, retries, or contribution attribution.
- Keep sequential processing preferences, local stop conditions, and client display progress in the client. The server remains authoritative for campaign availability, account caps, lease validity, and accepted submissions.
- Provide account/campaign status queries derived from active jobs and compact validated-range summaries; do not persist per-run candidate allowances, counters, stop conditions, or lifecycle rows.
- Use Improvement 6's compact range summaries for retained history, keyed by account and campaign rather than by a persistent run.

**Storage outline:** Remove `runs` and `run_lifecycle`. Add direct `account_id` ownership to `jobs` and compact range-history records; replace `run_id` references in `lease_requests`, receipts/evidence access paths, and related tables with the smallest account/campaign/range identifiers needed. Retire run-specific lifecycle counters and indexes. Provider identities remain linked to the canonical account under Improvement 1; this is separate from assignment ownership.

**Migration and implementation outline:**

1. Inventory every run-scoped API, lifecycle transition, foreign key, query, index, and client-visible response.
2. Delete guest-owned runs and related guest data under Improvement 5 and Q6; do not migrate them to accounts. Retain account-owned run data only where it already has explicit account ownership.
3. Add direct account ownership and account-level outstanding-assignment accounting; backfill existing jobs and range summaries where ownership is proven.
4. Replace run creation/status/pause/resume/stop routes and client calls with account-scoped candidate-range operations. Keep lease and account-limit enforcement server-side.
5. Update result acceptance, idempotency, evidence, winner attribution, and cleanup to operate without `run_id` joins.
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
