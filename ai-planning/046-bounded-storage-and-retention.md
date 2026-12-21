# 046: Bounded storage and data retention

## Open questions

None currently identified. The questions from the 2026-12-21 review are
resolved and recorded below. The Q numbers are kept because the rest of the
document refers to them.

## Accepted decisions

- **Q1. Grace period before a settled range is compacted: about one hour.**
  The grace period only has to cover the client's upload-retry window and a
  quick look by an administrator. Make it a configuration value
  (`settledRangeGraceMs`, default 1 hour) that must be at least the longest
  client retry window. At about 104 settled ranges a second (length 16 in a
  month), every hour of grace holds about 375 MB of detail, so this window is
  the largest single lever on database size.
- **Q2. Credit events are rolled up when their range is compacted.** There is
  no separate ledger retention window. The ledger only ever holds credit for
  ranges that are not yet compacted. Corrections after compaction are written
  as an adjustment to an account and day, with a reason.
- **Q3. No archive.** Settled detail is deleted outright. What the project
  needs to keep is which ranges were searched, the best programs, and how much
  credit each person earned, and all three survive compaction. The cost is
  that "who validated range X?" can only be answered while the range is still
  inside its grace period.
- **Q4. Leaderboard programs are capped.** Keep the existing top 100 scores per
  length. For each score keep at most **1,000** tied programs, the earliest
  found, plus a count of all of them, and delete programs at scores that fall
  out of the top 100. Keep each account's own best program per length
  separately, so profiles (Proposal 045) still show it. Profiles decide
  "current winner" and "shared with N others" from scores and counts, not from
  which programs were kept (see "Personal bests"). Storing a tied group as a
  pattern instead of as separate programs is a follow-up (see "Follow-up:
  ties as patterns").
- **Q5. A storage budget is the limit.** Target 1 GB for the database plus its
  write-ahead log. Stop handing out new ranges at 2 GB, and also when free disk
  falls below 10%. Warn at 75% of either limit. Separately, cap the number of
  ranges in progress (default 200,000) so the in-flight detail can never
  exceed its share of the budget, however many computers join.
- **Q6. Measure before building compaction.** Run a seeded campaign of 10,000
  ranges through the full flow and record database, write-ahead log and object
  store bytes per range before and after a compaction pass, plus tie counts
  per score and how many of those ties differ only in nibbles the program
  never reads. The measurement becomes a CI storage test.

**Status:** Implemented locally (rollout steps 1–8); see "Implementation notes"
**Created:** 2026-12-21
**Builds on:** Proposal 019 (SQLite storage growth audit), Proposal 029
(candidate range validation state machine), Proposal 045 (contributor
profiles)

## Summary

The whole data store, meaning the SQLite database, its write-ahead log and the
object store, should stay under 10 GB, and ideally under 1 GB, whether the
campaign has searched a thousand ranges or a few hundred million, and however
fast the work arrives. Today it does not: several tables add rows for every
range, every credited event, every session and every reported program, and
keep them forever. SQLite also never shrinks its file after a delete, so even
deleted data would leave the file at its largest-ever size.

The rule this proposal applies is that **every table's size must be capped by
something small**: the number of ranges in progress, the number of people, the
number of lengths, or a fixed constant. Never by the total amount of work done.

Every table falls into one of four kinds:

1. **Live work.** Kept only while the work is in progress, plus Q1's grace.
2. **Settled facts.** Summaries whose size depends on people, lengths or
   campaigns: merged searched-range intervals, credit totals, best programs.
3. **Expiring records.** Sessions, tokens and login attempts, deleted soon
   after they expire.
4. **Audit records.** Low-volume administrator actions, kept.

A compactor moves data from the first kind to the second, a maintenance task
deletes expired records, and a storage task returns freed space to the disk on
a fixed cadence. The leaderboard, profiles and `/account` read only from the
summaries, so they stay correct after detail is deleted.

## Scale of the problem

A candidate range is one 7-nibble prefix covering 16⁹ (about 69 billion)
candidates, so a length *L* campaign has 16^(L−9) ranges. Each range is
searched twice (once, then again to validate). At an illustrative 188M
candidates per second per GPU (the figure in the native app mockup, not a
measurement), one search takes about six minutes and a settled range costs
about 12 GPU-minutes. Finishing a length in one month then needs:

| Length | Ranges | GPUs running all month | Ranges settled per second |
|---:|---:|---:|---:|
| 13 | 65,536 | ~18 | 0.03 |
| 14 | ~1M | ~290 | 0.4 |
| 15 | ~17M | ~4,700 | 6.5 |
| 16 | ~268M | ~75,000 | 104 |

Each settled range currently leaves at least one `validation_ranges` row, two
or more `validation_jobs` rows and their `validation_job_history` rows,
`validation_cycles` and `validation_events` rows, an
`accepted_submission_tombstones` row, an `accepted_product_decisions` row and
two or more `contribution_ledger` rows, each with indexes. At an illustrative
1 KB per range (Q6 measures the real figure), finishing length 16 needs about
270 GB of data that nobody reads once the range is settled.

Proposal 019 found that nothing bounded long-term growth. Some cleanup has
landed since: accepted jobs, their receipts, lease requests and reported
intervals are deleted when a range is committed
(`leaderboard-product-store.ts`), and lease-request tombstones expire. The
tables below are what remains.

## Measured baseline (Q6)

`web/local/src/dev/measure-storage.ts` drives ranges through the real lease,
submit, ingest, validate and commit flow with synthetic results (two
independent accounts per range, no winners) and reports bytes per table from
SQLite's `dbstat`. Measured on 2026-12-21 with 2,000 settled ranges, after
`VACUUM`:

| Table | Rows | Bytes per settled range |
|---|---:|---:|
| `validation_jobs` | 4,000 | 702 |
| `outbox` | 4,000 | 338 |
| `accepted_submission_tombstones` | 4,000 | 270 |
| `accepted_product_decisions` | 2,000 | 221 |
| `validation_ranges` | 2,000 | 211 |
| `lease_request_tombstones` | 4,000 | 205 |
| `validation_events` | 4,000 | 203 |
| `validation_job_history` | 4,000 | 100 |
| Everything else | | < 20 |
| **Whole file** | | **2,402** |

So a settled range costs about **2.4 KB**, not the 1 KB assumed above, and
finishing length 16 would need about 645 GB without compaction. Ranges with
winners add replay rows on top. Lease-request tombstones already expire after
their retry window; every other row in the table above is permanent today.

At 2.4 KB per range, the in-progress cap of 200,000 ranges holds about 480 MB,
and a one-hour grace at length-16 rates (about 375,000 ranges) holds about
900 MB. The budget table below uses these measured figures.

**The credit ledger is not written by the live service.** Nothing outside tests
calls `ContributionService.award`: real credit goes only to the
`validation_accounts` counters when a range is accepted. The
`contribution_ledger` rows assumed in "Scale of the problem" therefore do not
exist yet, and the leaderboard, profiles and daily totals do not move with
real work. Connecting accepted ranges to the ledger is a separate decision.
Until then, Q2's rollup has nothing to roll up; the snapshot still moves to
daily totals (rollout step 3) so that it stays bounded once credit is
connected.

## Table inventory

### Grows with work and is never deleted

| Table | Grows with | Change |
|---|---|---|
| `validation_ranges` | ranges | Delete when compacted; record coverage as merged intervals |
| `validation_jobs` | ranges × attempts | Delete with the range |
| `validation_job_history` | jobs × lease renewals | Delete with the range |
| `validation_cycles` | ranges × cycles | Delete with the range |
| `validation_events` | ranges × jobs | Fold into `validation_accounts` counters; delete with the range |
| `accepted_submission_tombstones` | accepted ranges | Delete with the range; late retries get "range already settled" |
| `accepted_product_decisions` | accepted ranges | Delete with the range; the idempotency check moves to the range row and the intervals |
| `jobs` that are never accepted (expired, returned, rejected) | failed attempts | Delete with the range |
| `contribution_ledger` | credited events | Roll up into daily totals when the range is compacted (Q2) |
| `contribution_pending` | evidence awaiting an award | Expire with its range; count the expiry on the account |
| `outbox` | ingestion and replay tasks | Delete dispatched rows after one hour |
| `replay_jobs`, `replay_witnesses` | winner claims | Keep witnesses for current verified bests and retained leaderboard programs; delete the rest with their range |
| `leaderboard_programs`, `leaderboard_program_contributors` | reported programs | Cap ties at 1,000 per score, count the rest, and delete programs at pruned scores (Q4) |
| Replay checkpoint objects (object store) | replays | Delete objects no longer referenced, after a one-hour grace (finding from Proposal 019) |

### Grows with time and is never deleted

| Table | Change |
|---|---|
| `account_sessions` | Delete one day after expiry or revocation |
| `native_access_tokens` | Delete one day after expiry |
| `native_device_authorizations` | Delete one day after expiry or consumption |
| `oauth_login_attempts` | Already partly cleaned; delete every attempt older than one day |
| `account_merge_challenges` | Delete one day after expiry or completion |

Deleting an expired session or token cannot sign anyone out early, because an
expired one is already refused.

### Bounded already

`accounts`, `account_identities`, `account_authorization`,
`account_admin_capabilities`, `contribution_aliases`,
`contribution_suppressed`, `contribution_profile_settings`,
`contribution_profile_snapshot`, the snapshot and build tables,
`contribution_daily_totals` (people × active days), `campaigns`,
`verified_bests`, `candidate_screening_metrics`, `account_campaign_progress`,
`leaderboard_score_batches` (100 scores per length), `ready_intervals`,
`lease_requests` and their tombstones, and `candidate_screening_claims`.

### Audit records, kept

`admin_audit_events`, `account_merge_audit`,
`account_merge_validation_evidence`, `campaign_admin_events`,
`campaign_inventory_events` and `certified_evaluator_events` record
administrator actions. They grow with people's decisions, not with work.

`generalized_candidate_coverage` records candidates skipped because a
generalization proved their result, so it must be kept for as long as the
coverage it proves. Q6 measures it; if it is large, merge adjacent rows the
same way as settled ranges.

## Range compaction

### When a range is settled

A range can be compacted when all of these are true:

- its state is `accepted`, the only terminal range state (a range whose
  results disagree goes to `needs_review` and waits for an administrator, who
  either accepts a result or restarts the range);
- `ingestion_complete = 1`;
- its product decision is committed and any replay task is dispatched;
- `cleanup_eligible_at` is older than Q1's grace period.

`cleanup_eligible_at` and its index already exist; nothing reads them yet.

### What compaction does

The compactor runs every minute in the existing replay supervisor, in batches
of about 500 ranges per transaction so it never blocks writers for long. It
keeps running batches until the backlog is empty. For each batch, in one
transaction, it:

1. moves the batch's ledger credit into the daily totals, if it is not
   already there, and records the expiry of any still-pending evidence;
2. updates the counters described below;
3. merges the batch into `settled_range_intervals`;
4. deletes the range's rows from every table in the first inventory list.

```sql
-- Merged, contiguous settled ranges. A fully searched length has one row.
CREATE TABLE IF NOT EXISTS settled_range_intervals (
  campaign_id  TEXT NOT NULL,
  start_prefix TEXT NOT NULL,   -- inclusive, as a fixed-width hex prefix
  end_prefix   TEXT NOT NULL,   -- exclusive
  PRIMARY KEY (campaign_id, start_prefix)
) WITHOUT ROWID;
```

Ranges are issued in order from the durable campaign cursor, so settled ranges
are mostly contiguous. The number of interval rows is at most about the number
of ranges in progress, and drops to one per campaign when a length finishes.
A range below the cursor with no live row and inside an interval is settled. A
submission for it gets a new, explicit "range already settled" result, which
replaces the per-range tombstones. Clients treat it like a successful upload.

### Cap on ranges in progress

The issuing code refuses to hand out a new range while the number of live
`validation_ranges` rows (in progress, awaiting review, or settled but inside
the grace period) is at the cap. Workers are told to wait and retry, as they
are today when no work is available. The cap defaults to 200,000 and is a
configuration value. Ranges awaiting an administrator count against it and
raise an alert when they exceed 1% of the cap, so a review backlog cannot
silently consume the budget.

### Counters that replace live counting

Proposal 045's profile and the existing `/account` summary both count ranges
by status by scanning `validation_jobs`. After compaction those rows are gone,
so both would undercount. Replace the scan with counters per account and
campaign, updated in the same transaction as each state change:

```sql
CREATE TABLE IF NOT EXISTS account_range_status (
  account_id    TEXT NOT NULL,
  campaign_id   TEXT NOT NULL,
  validated     INTEGER NOT NULL DEFAULT 0,
  being_checked INTEGER NOT NULL DEFAULT 0,
  under_review  INTEGER NOT NULL DEFAULT 0,
  not_accepted  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, campaign_id)
) WITHOUT ROWID;
```

Each primary attempt moves one count from one status to another as its range
changes state, following the mapping `accountContributionSummary` uses today
(latest primary attempt per range). A one-time backfill computes the counters
from the current tables, and a test compares them with the old scan for every
account before the scan is removed. A profile load then costs the same for
every contributor, however many ranges they have done.

### Personal bests

Profiles show each contributor's best program per length. When ties are
capped and low scores are pruned (Q4), a contributor's best may no longer be
in the leaderboard tables. Keep it separately, bounded by people × lengths:

```sql
CREATE TABLE IF NOT EXISTS account_personal_bests (
  account_id         TEXT NOT NULL,
  campaign_id        TEXT NOT NULL,
  semantics_revision TEXT NOT NULL,
  program_length     INTEGER NOT NULL,
  output_length      TEXT NOT NULL,
  candidate_id       TEXT NOT NULL,
  start_id           TEXT NOT NULL,
  end_id             TEXT NOT NULL,
  contributors       INTEGER NOT NULL DEFAULT 1,  -- accounts credited with this program
  found_at_ms        INTEGER NOT NULL,
  PRIMARY KEY (account_id, campaign_id, semantics_revision, program_length)
) WITHOUT ROWID;
```

When a range is committed, each credited account's row is replaced only if the
new program scores higher; when another account is credited with a program
already stored as someone's best, that row's `contributors` count goes up.

`readProfileFinds` reads only from this table, so a profile never depends on
which tied programs the leaderboard kept:

- **Current winner** is true when the stored score equals the top retained
  score for that length and campaign. Someone whose tied winning program fell
  outside the 1,000 kept is still shown as a current winner.
- **Shared with N others** is `contributors − 1`.

### Tie counts on the leaderboard

`leaderboard_score_batches` gains `tied_programs INTEGER NOT NULL`, the number
of distinct programs found at that score, including any beyond the cap. The
current-winners view lists the kept programs and, when the count is larger,
says "and N more". The kept programs are the earliest found, so the list does
not change as new ties arrive, and the first finders are always shown.

## Credit ledger rollup

The leaderboard refresh currently rebuilds totals by scanning
`contribution_ledger` from the first row on every refresh, so it slows down as
the ledger grows as well as taking space.

1. **Read totals from daily rows.** Change the snapshot build to read
   `contribution_daily_totals` (added by Proposal 045, and already complete
   for all history) instead of the ledger. Lifetime totals are sums of daily
   rows; last-30-day totals are sums of the last 30 days. Refresh cost then
   depends on people and days, not on events.
2. **Roll up at compaction (Q2).** Every award already writes its daily row in
   the same transaction, so deleting the ledger rows with their range loses no
   total.
3. **Corrections after compaction** are written as an adjustment to an
   account and day with a reason, and update the daily rows.

## Returning space to the disk

SQLite keeps deleted pages inside the file for reuse, so the file never shrinks
on its own, and the write-ahead log can grow during long write bursts. A
storage task runs on a fixed cadence:

| Every | Action | Bound per run |
|---|---|---|
| 1 minute | Compaction and expiry batches (above) | until the backlog is empty, in short transactions |
| 5 minutes | `PRAGMA wal_checkpoint(TRUNCATE)` | skipped if a writer holds the lock; retried next run |
| 1 hour | `PRAGMA incremental_vacuum(N)` | at most 25% of free pages or 64 MB, whichever is smaller |
| 1 hour | Replay checkpoint object cleanup | at most 1,000 objects |

Supporting settings:

- **`auto_vacuum = INCREMENTAL`.** It can only be switched on by a full
  `VACUUM`. The service is not live, so do it once in the schema migration
  that ships this proposal; the database is small now and the copy is quick.
- **`journal_size_limit = 64 MB`,** so the log file is truncated after a
  checkpoint instead of keeping its largest size.

Each run records how many pages it freed and how long it took, so the cadence
and bounds can be tuned against Q6's measurements.

## Storage budget

| Component | What caps it | Rough size |
|---|---|---|
| Detail for ranges in progress | in-progress cap (200,000) × 2.4 KB measured | ~480 MB |
| Grace-period detail | one hour (Q1) × 2.4 KB measured | ~900 MB at length 16; ~3 MB at length 14 |
| Searched-range intervals | ranges in progress | < 10 MB |
| Accounts, aliases, settings, profile snapshot | people | ~10 MB per 10,000 people |
| Daily totals | people × active days | ~20 MB per 10,000 people per month |
| Range-status counters, personal bests | people × lengths | a few MB |
| Leaderboard programs and contributors | 100 scores × 16 lengths × 1,000 ties | expected < 100 MB; worst case ~400 MB |
| Best results, replay witnesses | lengths × retained programs | < 50 MB |
| Sessions, tokens, login attempts | active users × one day | a few MB |
| Audit records | administrator actions | < 10 MB |
| Write-ahead log | checkpoints and `journal_size_limit` | ≤ 64 MB at rest |
| Replay checkpoint objects | replays in progress | measured by Q6 |
| **Expected total** | | **~0.6 GB at length 14–15; ~1.5 GB at length 16** |

With measured bytes per range, length 16 at one-month rates is above the 1 GB
target but below the 2 GB stop, and most of that is the one-hour grace. The
two settings that bring it under 1 GB are a shorter grace (15 minutes holds
about 225 MB at length 16) and a lower in-progress cap. Both are configuration
values. The tie cap's worst case adds about 400 MB; an earlier draft capped
ties at 10,000, whose worst case alone was about 4 GB.

## Monitoring and limits

- Show on the administrator console (Proposal 047):
  database, log and object-store bytes against the budget; free disk; rows per
  table; ranges in progress against the cap; ranges awaiting review; the
  compaction backlog; and the last run of each storage task.
- Warn at 75% of the 1 GB budget or the in-progress cap. Stop handing out new
  ranges at 2 GB, at 10% free disk, or at the in-progress cap (Q5). Submitting
  results for ranges already handed out always continues, so a stop never
  loses work.

## Testing

- **Compaction correctness.** After compacting a seeded campaign: coverage
  equals the intervals; late submissions and retries for settled ranges get
  "range already settled"; verified bests, leaderboard rows, profiles and
  `/account` are unchanged.
- **Counter parity.** For every account, `account_range_status` equals the old
  scan before compaction, through every state transition, and after a merge.
- **Ledger rollup.** Leaderboard totals and ranks are unchanged by compaction;
  corrections before and after compaction both reach the daily rows.
- **Caps.** The in-progress cap stops issuing and resumes when ranges settle;
  the tie cap keeps the 1,000 earliest programs and counts the rest; personal
  bests, the current-winner badge and the shared count survive pruning and the
  cap.
- **Space return.** After compaction and an incremental vacuum run, the file
  size falls; the log is at most 64 MB after a checkpoint.
- **Crash safety.** Kill the process mid-batch and mid-vacuum; on restart
  nothing is lost or double counted.
- **Storage regression test.** The Q6 measurement runs in CI at a small size
  and fails if bytes per range in progress rise above a threshold.

## Implementation notes

All eight rollout steps are implemented in `web/local`. What differs from the
design above, and what was learned:

- **Measured after compaction (Q6).** With 10,000 settled ranges the database
  holds about 2.6 KB per range before compaction and about 250 bytes after.
  The 250 bytes are all lease-request tombstones, which expire on their own,
  so the lasting cost of a settled range is close to zero.
  `test/server/storage-budget.test.ts` compares 600 and 1,000 ranges in CI:
  compacted ranges must cost under 80 bytes each apart from those tombstones,
  and live ranges under 3 KB.
- **No ledger rollup.** The live service never writes the credit ledger (see
  "Measured baseline"), so step 6 has no ledger rows to roll up. Compaction
  keeps every account's counts in `account_range_status`.
- **Snapshot fix.** Moving the snapshot to daily totals exposed a bug: the
  snapshot build started from the empty ledger and never began. It now
  starts from its metadata row.
- **Replay outbox fix.** A replay was queued in the outbox even when it was
  already finished, which kept its row alive forever and blocked cleanup.
  Only queued replays are announced now.
- **Expiry scope.** The expiring-record task also covers the sign-in
  library's `session` and `verification` tables. Native device
  authorizations are deleted only when no credentials or access tokens
  still point at them.
- **Late retries.** A retry for a compacted range gets the
  "already recorded" batch status that clients already treat as success.
  `SubmissionReceipt.settled` marks this case for the server.
- **Ties.** `leaderboard_score_batches.tied_programs` counts every distinct
  tied program. The current-winners response carries that count as
  `tied_programs`, and the page shows "and N more tied programs, counted but
  not listed".
- **Limits.** The free-disk limit uses the server's own disk probe and can
  be changed with `P18_MIN_FREE_DISK_FRACTION`. The service rechecks limits
  every minute and logs a warning when they change. The administrator
  overview's storage panel shows the budget, warnings, the last run of each
  storage task, and the largest tables from an hourly report.

## Rollout

1. Measure (Q6) and record the baseline in this proposal.
2. Add `account_range_status` and `account_personal_bests` with backfill and
   parity tests; switch the profile and `/account` to them.
3. Switch the snapshot build to daily totals.
4. Switch the database to incremental auto-vacuum and add the storage cadence.
5. Add expiring-record and replay checkpoint cleanup.
6. Add range compaction with ledger rollup, the in-progress cap and the
   "range already settled" result.
7. Add the tie cap and score pruning for leaderboard programs.
8. Add the budget, monitoring and stop thresholds.

Each step can ship alone. Steps 2 and 3 must land before steps 6 and 7,
because they stop the pages depending on the rows those steps delete.

## Follow-up: ties as patterns

Large ties are likely in this search. If the best program halts before reading
its last few nibbles, every value of those nibbles gives the same output: one
unread nibble makes 16 ties, two make 256, three make 4,096. So the top score at
a length can pass 1,000 ties made only of trivial variants of one program.

A better representation stores such a group once, as a pattern, for example
"`3A07F2C9` followed by any 3 nibbles", with the number of programs it stands
for. The generalization feature already records skipped candidates as
patterns (`generalized_candidate_coverage`, `generalization-pattern.js`). With
patterns the cap would rarely be reached, and the leaderboard could say
"4,096 variants" exactly.

This is not part of this proposal. Q6's measurement records how many ties at
the top scores are unread-nibble variants, which decides whether the
follow-up is worth a proposal of its own.

## Alternatives considered

- **Archive deleted detail.** Rejected (Q3): it moves the growth to another
  place, and the facts that matter survive compaction.
- **Bigger ranges.** Fewer, larger ranges reduce rows per candidate, but make
  each unit of work longer and lost work more expensive. Retention is needed
  anyway for sessions, events and programs.
- **Move to a server database.** Postgres or similar would hold more, but
  unbounded growth is a design problem, not a SQLite limit, and the local
  runtime should stay a single file.
- **Full `VACUUM` on a schedule.** It rewrites the whole file and needs the
  same space again on disk while it runs; incremental vacuum frees space in
  small steps instead.

## Related proposals

- 019: SQLite storage growth audit (the findings this proposal acts on)
- 029: Candidate range validation state machine
- 047: Administrator operations and trust console
- 045: Public contributor profile pages (adds daily totals, counts ranges by
  status, and shows each contributor's finds)
