# 046: Bounded storage and data retention

## Open questions

### Q1. How long after a range settles may its detailed records be deleted?

**Why it matters:** Compaction (see "Range compaction") deletes a range's
jobs, history and receipts. Any process that can still reopen, dispute or
audit the range in detail must finish first. Today an administrator can
restart a range only while it is `needs_review`, which is never a settled
state, but a short grace period also absorbs late retries and clock skew.

**Worked example:** A volunteer's laptop sleeps mid-upload and retries the
same submission two days later. If the range was compacted an hour after it
was accepted, the retry gets "range already settled" (correct, and harmless).
If an administrator wants to inspect which two accounts agreed on it, the
detail is gone. With a 7-day window the inspection still works for a week.

**Options:**

- **A — 7 days after settlement:** Covers retries and routine inspection.
  Storage carries about one week of detail, which is small.
- **B — 30 days:** More time for manual investigation; four times the live
  detail at steady state.
- **C — Immediately on settlement:** Smallest database, but no window to
  investigate a range after the fact.

**Recommendation: A — 7 days.** It is long enough for every automatic retry
and for an administrator to look at a range that surprised someone, and the
retained detail stays a small fraction of total storage. Make it a
configuration value so it can be raised without a release.

### Q2. How long are individual credit events kept before they are rolled up?

**Why it matters:** The contribution ledger records one row per credited
event, so it grows with the number of ranges. Individual events are needed to
correct a specific award (`adjust`), and to explain a contributor's credit.
After rollup only per-account, per-day totals remain.

**Worked example:** A replay later proves that one range was credited by
mistake. Within the window, the operator adjusts that exact ledger event and
the history shows why. After the window, the correction becomes an
account-and-day adjustment with a reason, without a link to the original
event.

**Options:**

- **A — 90 days:** Covers every correction path the service has today
  (replays and reviews finish in hours or days), with a quarter of margin.
- **B — 365 days:** A year of per-event history; roughly four times the
  ledger size of A.
- **C — Forever:** The ledger stays the unbounded table this proposal exists
  to remove.

**Recommendation: A — 90 days.** Corrections happen close to the work, and
daily totals already carry everything the leaderboard, profiles and
`/account` show. Keep a configuration value, and export rolled-up events to
the object store first if Q3 chooses an archive.

### Q3. Should deleted detail be archived outside SQLite?

**Why it matters:** Deleting detail is irreversible. An archive keeps the
ability to answer a rare question ("who validated range X in March?") without
keeping it in the live database.

**Worked example:** A researcher asks for proof that every length-12 range
was searched twice by independent accounts. Without an archive, the answer is
the coverage intervals and the policy that was in force. With an archive, the
per-range agreeing accounts can be produced.

**Options:**

- **A — Archive range and credit detail as compressed NDJSON in the object
  store, then delete:** Live database stays small; archive files are cheap
  and can be expired later by their own policy.
- **B — Delete without archiving:** Simplest; detail is gone for good.
- **C — Move detail to a second "archive" SQLite file:** Queryable, but it is
  the same unbounded growth in another file.

**Recommendation: A — compressed NDJSON archive.** It turns the decision into
"how long do we keep cheap files" rather than "do we lose evidence", and it
uses the existing object store. Archive writing must finish (and be fsynced)
before the delete transaction runs.

### Q4. Which tied and lower-scoring programs does the leaderboard keep?

**Why it matters:** `leaderboard_programs` and
`leaderboard_program_contributors` gain rows for every reported program.
`#pruneBatches` keeps only the top 100 scores per length but never deletes the
programs at pruned scores. Profiles (Proposal 045) also show each
contributor's own best program per length, which may be outside the top 100.

**Worked example:** A newer contributor's best length-9 program scores far
below the top 100. If pruned programs are deleted, their profile's "Finds"
table loses it. If nothing is deleted, every reported program stays forever.

**Options:**

- **A — Delete programs at pruned scores, and keep a separate personal best
  per account and length:** Leaderboard tables stay bounded by 100 scores per
  length; personal bests are bounded by accounts × 16.
- **B — Delete programs at pruned scores only:** Simplest; profiles of
  low-ranked contributors lose their finds.
- **C — Keep everything:** Unbounded.

**Recommendation: A — prune, with personal bests.** It keeps both pages
correct with storage bounded by score count and account count, not by work
done.

### Q5. What storage limits slow or stop new work?

**Why it matters:** Retention bounds steady-state size, but a burst of work,
a stuck compactor or a large WAL can still fill the disk. Running out of disk
mid-transaction is the worst failure mode for SQLite.

**Worked example:** The compactor fails silently for a month. Without a
limit, the disk fills and every write fails, including sign-in. With a
limit, new leasing pauses with a clear message while existing work can still
be submitted.

**Options:**

- **A — Two thresholds on free disk: warn at 20%, stop leasing new ranges at
  10%:** Simple, independent of measured bytes per range.
- **B — A fixed database size budget (for example 20 GiB):** Predictable, but
  needs measurement to set and ignores WAL and object store.
- **C — No limits; rely on monitoring:** Depends on someone watching.

**Recommendation: A — free-disk thresholds.** They protect against every
cause of growth, need no measurement to start, and can be tightened once Q6's
measurements exist.

### Q6. What are the real bytes per range?

**Why it matters:** Proposal 019's growth estimates are illustrative. The
retention windows above, and whether further compaction is worth it, depend
on measured numbers.

**Worked example:** If a settled range costs 600 bytes after compaction,
length 16 needs about 160 GB and further work is required. If it costs 0
bytes (only merged intervals), length 16 is effectively free.

**Options:**

- **A — Measure before implementing compaction:** Run a seeded campaign of
  10,000 ranges through the full flow, and record database, WAL and object
  bytes before and after a manual compaction pass.
- **B — Implement first, measure after:** Faster to ship, but the windows are
  chosen blind.

**Recommendation: A — measure first.** It takes a day, gives the baseline
that Proposal 019 asked for, and becomes a regression test for storage.

**Status:** Proposed
**Created:** 2026-12-21
**Builds on:** Proposal 019 (SQLite storage growth audit), Proposal 029
(candidate range validation state machine), Proposal 045 (contributor
profiles)

No implementation changes are included in this document.

## Summary

The database must stay roughly the same size whether the campaign has
searched a thousand ranges or a hundred million. Today it does not: several
tables add rows for every range, every credited event, every session and
every reported program, and keep them forever.

This proposal sorts every table into four kinds:

1. **Live work.** Kept only while the work is in progress.
2. **Settled facts.** Compressed into summaries whose size depends on
   accounts, lengths or campaigns, not on how much work was done.
3. **Expiring records.** Sessions, tokens and login attempts, deleted after
   they expire.
4. **Audit records.** Low-volume administrator actions, kept.

A background compactor moves data from the first kind to the second. The
leaderboard, profiles and `/account` are changed to read from the summaries,
so they stay correct after detail is deleted.

## Scale of the problem

A candidate range is one 7-nibble prefix covering 16⁹ (about 69 billion)
candidates. A length *L* campaign therefore has 16^(L−9) ranges:

| Length | Ranges |
|---:|---:|
| 10 | 16 |
| 12 | 4,096 |
| 14 | 1,048,576 |
| 16 | 268,435,456 |

Each settled range currently leaves at least: one `validation_ranges` row,
two or more `validation_jobs` rows and their `validation_job_history` rows,
`validation_cycles` and `validation_events` rows, an
`accepted_submission_tombstones` row, an `accepted_product_decisions` row,
and two or more `contribution_ledger` rows, each with indexes. At an
illustrative 1 KB per range, finishing length 16 needs about 270 GB of SQLite
data that nobody reads once the range is settled (see Q6 for measurement).

Proposal 019 found that nothing bounded long-term growth. Some cleanup has
landed since: accepted jobs, their receipts, lease requests and reported
intervals are deleted when a range is committed (`leaderboard-product-store.ts`),
and lease-request tombstones expire. The tables below are what remains.

## Table inventory

### Grows with work and is never deleted

| Table | Grows with | Change |
|---|---|---|
| `validation_ranges` | ranges | Delete when settled; record coverage as merged intervals |
| `validation_jobs` | ranges × attempts | Delete with the range |
| `validation_job_history` | jobs × lease renewals | Delete with the range |
| `validation_cycles` | ranges × cycles | Delete with the range |
| `validation_events` | ranges × jobs | Fold into `validation_accounts` counters; delete with the range |
| `accepted_submission_tombstones` | accepted ranges | Delete with the range; late retries get "already settled" |
| `accepted_product_decisions` | accepted ranges | Delete with the range; the idempotency check moves to the range row |
| `jobs` that are never accepted (expired, returned, rejected) | failed attempts | Delete with the range |
| `contribution_ledger` | credited events | Roll up into daily totals after Q2's window |
| `contribution_pending` | evidence awaiting an award | Expire after 30 days with a counted reason |
| `outbox` | ingestion and replay tasks | Delete dispatched rows after 7 days |
| `replay_jobs`, `replay_witnesses` | winner claims | Keep witnesses for current verified bests and retained leaderboard programs; delete rejected and superseded rows after Q1's window |
| `leaderboard_programs`, `leaderboard_program_contributors` | reported programs | Delete programs at pruned scores (Q4) |

### Grows with time and is never deleted

| Table | Change |
|---|---|
| `account_sessions` | Delete 30 days after expiry or revocation |
| `native_access_tokens` | Delete after expiry |
| `native_device_authorizations` | Delete 30 days after expiry or consumption |
| `oauth_login_attempts` | Already partly cleaned; delete every attempt older than 1 day |
| `account_merge_challenges` | Delete 30 days after expiry or completion |

### Bounded already

`accounts`, `account_identities`, `account_authorization`,
`account_admin_capabilities`, `contribution_aliases`,
`contribution_suppressed`, `contribution_profile_settings`,
`contribution_profile_snapshot`, the snapshot and build tables,
`contribution_daily_totals` (accounts × active days), `campaigns`,
`verified_bests`, `candidate_screening_metrics`, `account_campaign_progress`,
`leaderboard_score_batches` (100 scores per length), `ready_intervals`,
`lease_requests` and their tombstones, and `candidate_screening_claims`.

### Audit records, kept

`admin_audit_events`, `account_merge_audit`,
`account_merge_validation_evidence`, `campaign_admin_events`,
`campaign_inventory_events` and `certified_evaluator_events` record
administrator actions. They grow with people's decisions, not with work, and
are worth keeping.

`generalized_candidate_coverage` is coverage evidence: it records candidates
that were skipped because a generalization proved their result. It must be
kept for as long as the coverage it proves. Measure it under Q6; if it is
large, merge adjacent intervals the same way as settled ranges.

## Range compaction

### When a range is settled

A range is settled when all of these are true:

- its state is `accepted`, the only terminal range state (a range whose
  results disagree goes to `needs_review` and waits for an administrator,
  who either accepts a result or restarts the range);
- `ingestion_complete = 1`;
- every credit event for its jobs is in the ledger, not pending;
- its product decision is committed and any replay task is dispatched;
- `cleanup_eligible_at` is older than Q1's window.

`cleanup_eligible_at` and its index already exist; nothing reads them yet.

### What compaction does

A maintenance task in the existing replay supervisor runs in small batches
(say 500 ranges per transaction, so it never blocks writers for long):

1. If Q3 chooses an archive, write the batch's rows to a compressed NDJSON
   object and fsync it.
2. In one transaction, merge the batch into `settled_range_intervals`,
   update the counters described below, and delete the range's rows from
   every table in the first inventory list.

```sql
-- Merged, contiguous settled ranges. A fully searched length has one row.
CREATE TABLE IF NOT EXISTS settled_range_intervals (
  campaign_id TEXT NOT NULL,
  start_prefix TEXT NOT NULL,   -- inclusive, as a fixed-width hex prefix
  end_prefix   TEXT NOT NULL,   -- exclusive
  PRIMARY KEY (campaign_id, start_prefix)
) WITHOUT ROWID;
```

Ranges are issued in order from the durable campaign cursor, so settled
ranges are mostly contiguous and the table stays tiny. A range below the
cursor with no live row and inside an interval is settled. A submission for
it gets a new, explicit "range already settled" result, which replaces the
per-range tombstones. Clients treat it like a successful upload and move on.

### Counters that replace live counting

Proposal 045's profile and the existing `/account` summary both count ranges
by status by scanning `validation_jobs`. After compaction those rows are
gone, so both would undercount. Replace the scan with counters kept per
account and campaign, updated in the same transaction as each state change:

```sql
CREATE TABLE IF NOT EXISTS account_range_status (
  account_id   TEXT NOT NULL,
  campaign_id  TEXT NOT NULL,
  validated    INTEGER NOT NULL DEFAULT 0,
  being_checked INTEGER NOT NULL DEFAULT 0,
  under_review INTEGER NOT NULL DEFAULT 0,
  not_accepted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, campaign_id)
) WITHOUT ROWID;
```

Each primary attempt moves one count from one status to another as the range
changes state, following the mapping `accountContributionSummary` uses today
(latest primary attempt per range). A one-time backfill computes the
counters from the current tables, and a test compares the counters with the
old scan for every account before the scan is removed. This also makes a
profile load cost the same for every contributor, instead of growing with
how many ranges they have done.

## Credit ledger rollup

The leaderboard refresh currently rebuilds totals by scanning
`contribution_ledger` from the first row on every refresh, so it slows down
as the ledger grows, as well as taking space.

1. **Read totals from daily rows.** Change the snapshot build to read
   `contribution_daily_totals` (added by Proposal 045, and already complete
   for all history) instead of the ledger. Lifetime totals are sums of daily
   rows; last-30-day totals are sums of the last 30 days. Refresh cost then
   depends on accounts and days, not on events.
2. **Roll up old events.** Ledger events older than Q2's window are deleted
   (after archiving, if Q3 chooses it). Their amounts are already in the daily
   rows, written in the same transaction as the original award.
3. **Corrections after the window** are written as adjustments to an account
   and day with a reason, and still update the daily rows.
4. **Pending evidence** that has waited more than 30 days is expired, with
   the count recorded in `validation_accounts` for the operator.

## Expiring records

A daily maintenance pass deletes, in bounded batches, the session, token,
device-authorization, login-attempt and merge-challenge rows listed above
once they pass their windows. Deleting a session row after it expired cannot
sign anyone out early, because an expired session is already refused.

## Monitoring and limits

- Report database, WAL and object-store bytes, free disk, rows per table,
  the compaction backlog (settled ranges not yet compacted) and the age of
  the oldest pending credit, on the administrator console (Proposal 029).
- Apply Q5's thresholds before issuing new ranges.
- Run `PRAGMA wal_checkpoint(TRUNCATE)` after large compaction batches, and
  `PRAGMA incremental_vacuum` if the database uses incremental auto-vacuum
  (decide after Q6 whether the one-off cost of switching is worth it).

## Testing

- **Compaction correctness.** After compacting a seeded campaign: coverage
  equals the intervals; late submissions and retries for settled ranges are
  rejected exactly as before; verified bests, leaderboard rows, profiles and
  `/account` are unchanged.
- **Counter parity.** For every account, `account_range_status` equals the
  old scan, before compaction, through every state transition, and after a
  merge.
- **Ledger rollup.** Leaderboard totals and ranks are unchanged by rollup;
  adjustments inside and outside the window both reach the daily rows.
- **Crash safety.** Kill the process between archive write and delete, and
  mid-batch; on restart nothing is lost or double counted.
- **Storage regression test.** The Q6 measurement campaign runs in CI at a
  small size and fails if bytes per settled range rise above a threshold.

## Rollout

1. Measure (Q6) and record the baseline in this proposal.
2. Add `account_range_status` with backfill and parity tests; switch the
   profile and `/account` to it.
3. Switch the snapshot build to daily totals.
4. Add expiring-record cleanup (independent and low risk).
5. Add range compaction, the archive if chosen, and the leaderboard program
   pruning.
6. Add ledger rollup.
7. Add monitoring and the free-disk thresholds.

Each step is additive and can ship alone. Steps 2 and 3 must land before
steps 5 and 6, because they stop the pages depending on the rows that later
steps delete.

## Alternatives considered

- **Bigger ranges.** Fewer, larger ranges reduce rows per candidate, but they
  make each unit of work longer and make lost work more expensive. Retention
  is needed anyway for sessions, events and programs.
- **Move to a server database.** Postgres or similar would hold more, but
  unbounded growth is a design problem, not a SQLite limit, and the local
  runtime should stay a single file.
- **Partition by campaign and drop old campaigns.** Useful later, but a
  single length-16 campaign is itself the problem.

## Related proposals

- 019: SQLite storage growth audit (the findings this proposal acts on)
- 029: Candidate range validation state machine
- 045: Public contributor profile pages (adds daily totals, and counts
  ranges by status)
