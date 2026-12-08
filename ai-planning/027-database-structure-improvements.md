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

### Q2. How should a person link another provider to an existing account?

**Why it matters:** The system must prove that the person controls both the existing account and the new provider identity. Linking based only on provider-supplied email addresses can merge accounts that belong to different people or that use shared, changed, or unverified email addresses.

**Worked example:** A person is signed in with Google and chooses “Add GitHub.” The GitHub callback returns an identity already linked to another account. The product needs a defined outcome; silently moving that identity could give the current user access to the other account.

**Options:**

- **A — Require an authenticated session and an explicit link action:** Complete a fresh OAuth flow, then attach the verified provider subject to the signed-in account. If that identity already belongs to another account, stop and offer recovery rather than merging automatically.
- **B — Automatically merge matching provider emails:** Convenient when emails match, but relies on email equivalence and verification behavior across providers and can merge the wrong accounts.
- **C — Allow linking only through an administrator or support process:** Gives tighter manual control but makes routine account setup slower and harder to self-serve.

**Recommendation: A — Require an authenticated session and an explicit link action.** It proves control of both sides without treating email as a stable identity. The cost is an extra sign-in step when adding a provider.

### Q3. What should happen to existing accounts that a person wants to combine?

**Why it matters:** Adding a second login method to one account is different from merging two already-created application accounts. A migration must not silently combine sessions, contribution records, guest memberships, or audit history.

**Worked example:** A user has an existing Google account with past contribution history and an email account created later. If the user signs into one and links an identity that is already attached to the other, the implementation needs to preserve ownership and explain whether historical data moves.

**Options:**

- **A — Support identity linking only; handle existing duplicate accounts through a separate reviewed recovery/merge flow:** Keeps this proposal bounded and avoids silent data movement, but may require support when a user has already created duplicates.
- **B — Build a self-serve account merge flow in this proposal:** Resolves duplicates in-product, but adds ownership proofs, conflict rules, audit requirements, and migration complexity.
- **C — Never merge accounts:** Simple to enforce, but leaves duplicate accounts and histories permanently separate.

**Recommendation: A — Support identity linking only, with a separate reviewed recovery/merge flow for existing duplicates.** It delivers multiple sign-in methods without making account merging an implicit side effect. The merge policy remains a separate design decision before any merge tooling is built.

### Q4. How should the system compare aliases when enforcing global uniqueness?

**Why it matters:** A uniqueness constraint needs one stable comparison rule. If `Ada` and `ada` are treated as distinct, users may see duplicate-looking names even though the database technically considers them different.

**Worked example:** An existing account uses `Ada`. Another user tries to claim `ada`. With exact-string uniqueness the second claim succeeds; with normalized case-insensitive uniqueness it is rejected consistently.

**Options:**

- **A — Compare exact stored strings:** Simple and preserves current spelling exactly, but allows aliases that differ only by capitalization or Unicode normalization to coexist.
- **B — Compare a normalized key:** Keep the chosen display spelling, but enforce uniqueness on a server-generated key made from trimmed NFKC-normalized, locale-independent lowercase text. This is more predictable for users but needs explicit normalization and migration handling.

**Recommendation: B — Compare a normalized key.** It makes global uniqueness match what users generally perceive as the same alias. The tradeoff is that the normalization rule becomes part of the stored-data contract and must be versioned carefully if it changes.

### Q5. How should an already-applied contribution be corrected without an award ledger?

**Why it matters:** The existing design calls for auditable ledger adjustments when credited work is later rejected or disputed. Moving totals onto account records removes the event history that currently explains each increment, so the system still needs a way to avoid duplicate reversals and show why the current total changed.

**Worked example:** A report passes its initial checks and adds 10 search Credits to an account. A later replay rejects the report. Retrying that rejection handler must subtract 10 only once, and an operator needs to see the source report and assurance result that caused the correction.

**Options:**

- **A — Keep current credit state on the source work record:** Store the applied amount/category and whether it is currently credited on the job or accepted report. Update account totals in the same transaction as that state transition. Corrections reverse the current amount once, using the source record and assurance evidence for explanation. This avoids a separate ledger but does not preserve a complete history of every intermediate total.
- **B — Retain a compact adjustment ledger:** Store aggregate totals on accounts but keep one event row per correction. This preserves correction history, but retains a growing event table and part of the storage cost the proposal aims to remove.
- **C — Never change credited totals after award:** Keeps writes simple, but leaves incorrect totals in place when later evidence invalidates work.

**Recommendation: A — Keep current credit state on the source work record.** The source submission and replay records already identify the work and its assurance outcome. A transactional credited-state transition can prevent duplicate increments and reversals without retaining a separate award history. The tradeoff is that account totals cannot be reconstructed from a historical sequence of award events alone.

## Status and metadata

**Status:** Proposed<br>
**Created:** 2026-12-08<br>
**Current improvement count:** 4

## Summary

This proposal is a running register of database-structure improvements to review before expanding the rest of the program. The first improvement lets one application account have multiple verified login identities, such as Google and GitHub, while keeping contribution history and sessions attached to one stable account ID. The second requires account aliases to be globally unique. The third removes per-range persistence for suffix ranges that the server can certify and skip deterministically. The fourth stores contribution totals as account aggregates instead of a separate event-by-event award ledger.

The current database inventory is documented in [`notes/database-structure.md`](notes/database-structure.md). This proposal gathers design decisions; it does not itself change the schema or implementation.

## Improvement register

### Improvement 1 — Separate application accounts from provider identities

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
- Existing OAuth sessions, guest memberships, contribution ownership, and Better Auth mappings retain their intended account owner through migration.
- Account identity linking and any later account merge behavior are auditable.

### Improvement 2 — Require globally unique contribution aliases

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

**Problem today:** `contribution_ledger` stores a row for each awarded unit and adjustment, including contributor, category, amount, source/event IDs, policy and weight versions, and evidence references. Public totals are computed by scanning those events into snapshot aggregates. This makes the ledger an event history whose size grows with awarded work. The design in Proposal 018 also calls for append-only ledger adjustments when credits are corrected; this improvement changes that storage choice while preserving assurance checks and duplicate-credit protection. See [`contribution-store.ts`](../web/local/src/stores/contribution-store.ts#L17) and [the existing credit policy](018-browser-volunteer-search-website.md#L551).

**Goal:** Keep current lifetime contribution totals on the canonical account record and increment or decrement them as qualifying work is accepted or corrected. Do not create a separate row for each award.

**Proposed behavior:**

- After Q1 selects the canonical account principal, store exact lifetime search and validation totals on that account. Keep account IDs and totals private in public responses; public leaderboard output continues to use opted-in aliases.
- Apply a credit only after winner replay and the assigned assurance policy succeed. The amount and weight remain server-assigned and versioned as described in Proposal 018; this proposal changes persistence, not what qualifies for credit.
- Update the account total and the source work record's current credit state in one transaction. The source record must hold enough information to make retries idempotent and corrections reversible exactly once. Do not add a separate award-event table.
- Preserve the existing lifetime and last-30-days leaderboard behavior with bounded daily aggregate rows keyed by account and date. These rows hold daily sums, not individual award/evidence events, and can be expired after they leave the rolling window.
- Until a guest's work is claimed, keep aggregate guest totals keyed by guest ID. When that guest is linked to an account, transfer the totals once in the same transaction that records the membership/link so retries cannot double-credit. Do not keep one ledger row per guest award.
- Preserve source submission, replay, and assurance evidence in their existing work records. Those records explain the current contribution state; the account totals are the fast read model.

**Storage outline:** Add lifetime search and validation aggregate fields to the canonical account table; add bounded daily aggregate rows for rolling totals and one aggregate row per unclaimed guest. Retire `contribution_ledger` and `contribution_pending` after all accepted work states can be represented by source-work credit state and totals. If the current schema requires pending evidence to survive an assurance decision, keep that evidence on its existing submission/work record rather than copying each award candidate into a new event ledger.

**Migration and reconciliation outline:**

1. Before migration, group existing ledger entries by contributor and category, summing signed award and adjustment amounts into lifetime totals.
2. Build daily sums for the active last-30-day window and guest totals for unclaimed guest identities.
3. Compare the derived totals with current public snapshots and inspect any discrepancy before switching reads to account aggregates.
4. Add aggregate fields and daily/guest aggregate storage, then backfill in bounded batches while the ledger remains available for comparison.
5. Route future credit state changes through one transaction that updates both the source work record and the relevant aggregate.
6. After reconciliation and restart checks, retire the ledger and pending-event tables. Do not delete them until the migration has a verified backup and the aggregate totals match.

**Acceptance criteria:**

- A qualifying work unit increments its contributor's aggregate exactly once, even when receipt, replay, or award processing is retried.
- Splitting or resubmitting work cannot multiply credit for the same stable credit unit.
- A correction can reverse or change the current aggregate once, with the source work and assurance records identifying its reason.
- Guest aggregate totals transfer to an account once when the guest is claimed; the transfer is safe to retry.
- Lifetime totals are available from the account aggregate, and last-30-day totals come from bounded daily sums rather than a scan of award events.
- There is no per-award ledger row written for newly credited work.
- Aggregates remain consistent after restart and can be reconciled against source work state.

## How to add future improvements

Add each additional database concern as a numbered improvement in the register, with its current behavior, desired outcome, relationships/constraints involved, migration implications, and acceptance criteria. Keep decisions that affect safety, data ownership, or compatibility in the Open questions section above, and update the current improvement count.

## Out of scope

- Implementing this schema or changing the running database.
- Automatically merging duplicate accounts.
- Adding providers beyond those already supported by the application.
- Changing campaign, candidate-range, lease, replay, or contribution semantics unless a later improvement explicitly covers them.
