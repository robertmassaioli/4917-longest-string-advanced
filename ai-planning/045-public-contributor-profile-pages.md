# 045: Public contributor profile pages

**Status:** Proposed
**Created:** 2026-12-20

No implementation changes are included in this document.

## Summary

Add an opt-in **public profile page** for each contributor so that one
volunteer (user A) can see how another (user B) is going: where B ranks, how
much B has contributed, how active B has been recently, and which programs B
has helped to find. Today the only public view of a contributor is a single
row on the leaderboard, and the only detailed view is the private `/account`
page that shows a volunteer their own numbers.

A profile is a read-only, privacy-preserving projection of data the server
already holds. It reuses the existing public identity (alias plus Meshvatar
avatar), the existing contribution ledger and leaderboard snapshot, and the
existing winner projection. It adds one consent switch, one small daily
rollup table, one new snapshot phase, one public read endpoint, and one web
route.

The central design rule is that **consent to be named on the leaderboard is
not consent to be profiled.** A profile exposes history over time and a
personal-best table, which a single leaderboard row does not. It is therefore
a second, explicit opt-in, off by default, and it cannot outlive the alias
opt-in it depends on.

## Current behavior

Verified against the `continue-webgpu-next` worktree:

- **Public identity.** Accounts have a private `account_id` and a stable
  `robohash_id` (a UUID v4). The `robohash_id` is already returned by every
  public leaderboard response and seeds the Meshvatar avatar (Proposal 043).
  An alias is optional and unique after normalization; it is shown publicly
  only when `contribution_aliases.opted_in = 1`, `deleted = 0`, and the alias
  is not null.
- **Anonymous rows.** The leaderboard lists *every* contributing account. One
  with no public alias appears as "No alias selected", marked "uncredited",
  with only its avatar to identify it.
- **Ranking.** `GET /api/v1/leaderboard/contributions` returns a bounded
  snapshot (default 100 rows, at most 500). Rows are ordered by lifetime total
  credit (Search plus Validation) using one comparator, with a deterministic
  tie-break. Each row carries lifetime and last-30-day totals. The snapshot is
  built incrementally by `refreshSnapshot` through the phases `events`,
  `owners` and `rank`, and published atomically with a revision check.
  Accounts below the cut-off have no rank anywhere in the product.
- **Contribution ledger.** `contribution_ledger` is append-only, with
  per-event `occurred_at_ms`, `category` (`search` or `validation`), `amount`,
  and adjustment events. There is no per-day or per-account rollup, and no
  index suited to reading one account's history.
- **Winners.** `SqliteWinnerReadStore.readAccount(accountId)` already returns
  an account's best program per length, from the retained
  `leaderboard_program_contributors` projection, honoring suppression. It
  backs the private `GET /api/v1/account/winners`. `readCurrentWinners`
  returns the tied current winners per length with their public contributors.
- **Private detail.** `/account` shows candidate ranges processed, a
  receipt-and-validation breakdown (validated, being checked, under review,
  not accepted), recent ranges, and personal bests.
- **Suppression.** `suppressContributor` removes an account from public
  snapshots and winner views and marks its alias deleted and opted out.

## Goals

- Let anyone see how a consenting contributor is progressing: standing,
  totals, recent activity and best finds.
- Make the profile feel consistent with the leaderboard. The same snapshot
  revision produces the same rank and totals on both pages.
- Make consent explicit, granular, revocable, and effective immediately on
  revocation.
- Disclose nothing that is operational, punitive, or personally identifying.
- Let a signed-in volunteer preview their own profile before sharing it.
- Reuse existing stores, the Protobuf transport (Proposal 031), Meshvatar
  avatars, and the emulator link used by winners.
- Stay within the local SQLite runtime and its incremental, budgeted refresh
  model.

## Non-goals

- Following, messaging, comments, reactions, badges that are awarded by other
  users, or notifications when someone's profile changes.
- Showing who viewed a profile, or recording per-profile view counts.
- Exposing anything about a running session: no live presence, current speed,
  hardware, backend or run configuration.
- Making profiles discoverable by search engines.
- Changing credit, reliability, trust, or validation rules.
- A native Qt profile screen. The native app can later link to the web page.
- Letting an account have a profile without a public alias.

## What a profile shows

| Section | Content | Source |
| --- | --- | --- |
| Identity | Alias, Meshvatar avatar, contributing since (month and year), recent activity bucket | Alias store; first daily row; last daily row |
| Standing | Lifetime rank out of N contributors; lifetime total credit split into Search and Validation; last-30-day totals | Profile snapshot rows, same revision as the leaderboard |
| Volume | Candidate ranges credited (lifetime and last 30 days) | Daily rollup |
| Activity | Credit per UTC day for the last 30 days; credit per UTC week for the last 26 weeks | Daily rollup |
| Finds | Best program per length held by this contributor, flagged when it is a current winner, with "Run in emulator" links and a "shared with N others" count | `readAccount` projection |
| Footer | "As of" snapshot time, and a one-line explanation of how credit is earned | Snapshot |

Recent activity is a coarse bucket (today, this week, this month, earlier),
not a timestamp. Times of day are never shown. Day boundaries are UTC and are
labelled as such, so the page does not reveal a contributor's time zone.

### Never public

These stay private even for a public profile, and the API must have no field
for them:

- Email, name, sign-in provider, account ID, session or IP data.
- Role, administrator capabilities, trusted-contributor status
  (Proposal 026), and the Reliability score and its penalties
  (Proposal 034). These are operational and assurance signals. Publishing
  them would invite gaming and could shame people whose device or network
  merely failed.
- Receipt state for ranges that are being checked, under review, or not
  accepted, and credit adjustments or reversals as individual events. Only
  net totals appear.
- Device check results, speed tests, run configuration, schedules, wake-lock
  or battery behavior, and any exact timestamp.
- The aliases of co-credited contributors on a shared find. A count is shown
  instead, so one person's profile never becomes a roster of others.

## Consent and visibility model

Add a persisted per-account flag, `profile_public`, default `0`. A profile is
**effectively public** only when all of these hold at request time:

1. `profile_public = 1`.
2. The alias is non-null, `opted_in = 1`, and `deleted = 0`.
3. The account is not in `contribution_suppressed`.

States:

| State | Who sees what |
| --- | --- |
| Private (default) | Anyone else gets the same 404 as for an unknown ID. The owner can open a preview of their own profile, marked "Only you can see this". |
| Public | Any visitor, signed in or not, can see the profile. |
| Withdrawn | Any of the three conditions failing returns 404 immediately. |

Invariants, enforced in the store inside one transaction:

- **Dependent consent.** `setAlias` with a null alias or `optedIn = false`
  sets `profile_public = 0`. Turning the alias off therefore turns the
  profile off, and turning the alias back on does not silently republish it;
  the owner must opt in to the profile again.
- **Suppression wins.** `suppressContributor` clears `profile_public` as well
  as the alias fields.
- **No retroactive exposure.** The migration adds the column as `0` for every
  existing account. Existing alias opt-ins do not publish profiles.
- **Revocation is live.** The read path checks the three conditions against
  current rows on every request. It does not rely on the snapshot's copy of
  the alias or flag, so withdrawing consent does not wait for the next
  refresh. The existing leaderboard lag for aliases is unchanged and out of
  scope here.
- **Uniform not-found.** Unknown, private, withdrawn, suppressed and deleted
  profiles all return the same status and body, so the endpoint cannot be
  used to learn whether a given `robohash_id` belongs to a contributor, or
  which anonymous leaderboard avatar is which account.

Anonymous leaderboard rows ("No alias selected") are never linked and can
never have a profile. The leaderboard row only links when the server marks it
profile-public, and a stale link degrades to the not-found page.

Profile pages are noindex (`X-Robots-Tag: noindex, nofollow` on the API and a
robots meta tag on the route). The aliases are pseudonyms, but nothing in the
consent copy promises indexing.

## URLs and identity

Canonical URL: `/contributors/:robohashId`.

The `robohash_id` is stable across alias changes and already public. Aliases
are mutable and reusable: if profiles were addressed by alias, a shared link
could later resolve to a different person who took over the alias, which is
both confusing and a minor impersonation vector. A friendlier
`/u/:alias` route may be added later as a redirect that resolves the alias at
request time and then redirects to the canonical URL. It is not part of the
first release.

The page shows the current alias. Previous aliases are not stored or shown.

## Data model

All changes are additive and follow the existing in-constructor migration
pattern in `SqliteContributionStore`.

```sql
-- 1. Consent flag.
ALTER TABLE contribution_aliases
  ADD COLUMN profile_public INTEGER NOT NULL DEFAULT 0
  CHECK (profile_public IN (0, 1));

-- 2. Daily rollup, written in the same transaction as each ledger append.
--    Amounts are TEXT bigints, as in the ledger.
CREATE TABLE IF NOT EXISTS contribution_daily_totals (
  account_id  TEXT    NOT NULL,
  day         INTEGER NOT NULL,         -- whole days since the Unix epoch, UTC
  search      TEXT    NOT NULL DEFAULT '0',
  validation  TEXT    NOT NULL DEFAULT '0',
  ranges      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, day)
) WITHOUT ROWID;

-- 3. Per-account profile rows, built with the leaderboard snapshot and
--    published atomically with it. Every contributing account gets a row
--    so a new opt-in, and the owner preview, work without waiting for a
--    refresh. Visibility is checked at read time, never stored here.
CREATE TABLE IF NOT EXISTS contribution_profile_snapshot (
  account_id        TEXT PRIMARY KEY,
  revision          INTEGER NOT NULL,
  refreshed_at_ms   INTEGER NOT NULL,
  lifetime_rank     INTEGER NOT NULL,
  ranked_total      INTEGER NOT NULL,
  search            TEXT NOT NULL,
  validation        TEXT NOT NULL,
  recent_search     TEXT NOT NULL,
  recent_validation TEXT NOT NULL,
  ranges            INTEGER NOT NULL,
  recent_ranges     INTEGER NOT NULL,
  first_day         INTEGER NOT NULL,
  last_day          INTEGER NOT NULL
);

-- Staging table for the build, with the same shape plus a sortable key.
CREATE TABLE IF NOT EXISTS contribution_profile_build (
  account_id TEXT PRIMARY KEY,
  total_key  TEXT NOT NULL,   -- fixed-width decimal of search + validation
  /* ...remaining columns as above... */
  rank INTEGER
);
```

Notes:

- `ranges` counts credit units that currently stand: non-adjustment ledger
  events minus the ones fully reversed by an adjustment. Pin this definition
  in tests (see Testing), because adjustments are the subtle case.
- Day and week buckets are computed from `occurred_at_ms` in UTC. Weeks start
  on Monday UTC. Weekly figures are summed from daily rows at read time.
- **Backfill.** Existing ledger history is folded into the daily table by a
  resumable, rowid-cursor job that shares the snapshot refresh's per-run event
  budget. A meta flag records completion. Until it is complete, the profile
  endpoint answers 503 "not ready" rather than showing partial history.
- The daily table is the only new write on the hot path. It is a single upsert
  per credited event, inside the existing ledger transaction.
- Retention: daily rows are kept for the life of the ledger. The API exposes
  only 30 days and 26 weeks, which bounds response size.

## Snapshot and rank pipeline

`refreshSnapshot` gains one phase after `rank`:

1. **`profiles`.** Page through `contribution_snapshot_build_accounts` in
   ascending `total_key` order, assigning ranks with the *same comparator and
   tie-break* the leaderboard uses, and write rows into
   `contribution_profile_build`. Work is budgeted by the existing
   `CONTRIBUTION_SNAPSHOT_REFRESH_MAX_EVENTS` limit, so a large refresh simply
   takes more calls.
2. **Publish.** The existing publish step already checks that the snapshot
   revision is unchanged before swapping. It additionally copies the staging
   rows into `contribution_profile_snapshot` and clears the staging table in
   the same transaction. A stale build is discarded exactly as the top-N build
   is today.

Consequences:

- A profile's rank and totals always equal the leaderboard's for the same
  `refreshed_at_ms`. The page shows that timestamp ("As of ...").
- Accounts outside the top N now have an exact rank, shown only on their own
  public profile.
- Cost is one extra ordered scan of the per-account build table per refresh,
  plus one row write per contributor. Both are bounded by contributor count,
  which is small for the local runtime.

Invalidating the snapshot (`#invalidateSnapshot`) also clears the profile
tables, so the two can never disagree about a revision.

## API

Protobuf, in `shared/proto/longest_string/v1/transport.proto`, regenerated with
`shared/generate-protobuf.mjs`. Existing messages gain fields only. No field
numbers are reused.

```proto
// Existing messages: new optional-by-default fields.
message ContributionRow     { /* ... */ bool profile_public = 9; }
message WinnerContributor   { /* ... */ bool profile_public = 4; }
message AccountSessionResponse { /* ... */ bool profile_public = 8; }

enum ActivityRecency {
  ACTIVITY_RECENCY_UNSPECIFIED = 0;
  ACTIVITY_RECENCY_TODAY = 1;
  ACTIVITY_RECENCY_THIS_WEEK = 2;
  ACTIVITY_RECENCY_THIS_MONTH = 3;
  ACTIVITY_RECENCY_EARLIER = 4;
}
message ProfileDay  { uint32 day = 1;        // days since epoch, UTC
                      ContributionTotals credit = 2; uint32 ranges = 3; }
message ProfileWeek { uint32 week_start_day = 1;  // Monday, UTC
                      ContributionTotals credit = 2; uint32 ranges = 3; }
message ProfileFind {
  uint32 program_length = 1;
  string program = 2;
  uint64 candidate_id = 3 [jstype = JS_STRING];
  uint64 output_length = 4 [jstype = JS_STRING];
  string semantics_revision = 5;
  CandidateRange candidate_range = 6;
  bool current_winner = 7;
  uint32 shared_with_others = 8;
}
message ContributorProfileResponse {
  uint64 snapshot_refreshed_at_ms = 1 [jstype = JS_STRING];
  string robohash_id = 2;
  string alias = 3;
  bool owner_preview = 4;                 // true only for a private profile seen by its owner
  uint32 lifetime_rank = 5;
  uint32 ranked_contributors = 6;
  ContributionTotals lifetime = 7;
  ContributionTotals last_30_days = 8;
  uint64 ranges_credited = 9 [jstype = JS_STRING];
  uint32 ranges_last_30_days = 10;
  optional uint32 first_credit_year_month = 11;   // e.g. 202611
  ActivityRecency recency = 12;
  repeated ProfileDay daily = 13;         // at most 30
  repeated ProfileWeek weekly = 14;       // at most 26
  repeated ProfileFind finds = 15;        // at most 16, one per length
  uint32 current_winner_count = 16;
}

message SetProfileVisibilityRequest  { bool public = 1; }
message SetProfileVisibilityResponse { bool profile_public = 1; }
```

Routes, registered in `server/http-api/routes/public.ts`:

| Route | Auth | Behavior |
| --- | --- | --- |
| `GET /api/v1/contributors/:robohashId/profile` | None. A session cookie is read only to recognize the owner. | 200 profile when effectively public, or when the caller owns it (`owner_preview = true` if private). 404 `profile not found` otherwise. 400 for a malformed ID. 503 while the snapshot or backfill is not ready. |
| `POST /api/v1/account/profile-visibility` | Signed-in account | Sets the flag. 409 if the account has no opted-in alias. Returns the effective state. |

HTTP details:

- `Cache-Control: private, no-cache` with an `ETag` derived from the snapshot
  revision and the visibility state. Shared caches must not retain a profile
  after its owner withdraws consent.
- The 404 body and status are identical for every non-visible case.
- Treat the alias as untrusted text, as Proposal 022 already requires, and
  validate the ID with the same UUID v4 pattern the web app uses.
- I did not find a per-client rate limiter on the existing public routes.
  Confirm before implementation; if none exists, add a simple limiter or rely
  on edge limits, because this is an unauthenticated, ID-keyed read.
- `finds` come from `readAccount(accountId)`, which already honors
  suppression. A new `readPublicProfileFinds` wrapper adds `current_winner`
  (matching the tied current winners) and `shared_with_others` (contributor
  count minus one) without returning any other account's identity.

## Web app

New route `/contributors/:robohashId` in `main.jsx`, a
`loadContributorProfile(robohashId)` function and state slot in
`site-controller.js`, and a `ContributorProfilePageView` in `views.jsx`. The
controller validates every field the same way it validates leaderboard data
(exact-decimal strings, bounded list lengths, UUID shape, alias length and
character rules) and treats any violation as an error state.

Layout (desktop; one column on mobile):

```text
+--------------------------------------------------------------+
| [avatar]  Alias                              Active this week |
|           Contributing since November 2026                    |
+----------------+----------------+----------------+-----------+
| Rank           | Lifetime       | Last 30 days   | Ranges    |
| #7 of 212      | 1,482 credits  | 96 credits     | 1,310     |
|                | S 1,100 V 382  | S 70  V 26     |           |
+----------------+----------------+----------------+-----------+
| Activity (UTC)      [ 30 days | 26 weeks ]                    |
|  ▁▂▂▅▇▃▁▁▂▆▇▇▅▂ ...        (data table available)             |
+--------------------------------------------------------------+
| Finds                                                         |
|  Length | Output  | Program    | Status          |            |
|   9     | 312     | 3A…F       | Current winner  | Run ↗      |
|   8     | 190     | 91…0       | Shared with 2   | Run ↗      |
+--------------------------------------------------------------+
| As of 20 Dec 2026, 13:40. Credit is earned by validated work. |
+--------------------------------------------------------------+
```

States: loading; ready; **not found** ("This profile is private or does not
exist", with a link to the leaderboard); not ready (snapshot or backfill
pending, with retry); error (with retry). The owner preview adds a banner,
"Only you can see this. Turn on public profile in Account to share it."

Entry points:

- Leaderboard rows link the alias to the profile when `profile_public` is set.
- Current-winner and winner lists link a contributor alias the same way, when
  `WinnerContributor.profile_public` is set.
- The account menu and `/account` page gain "View my profile".
- The alias settings card gains a separate checkbox, "Let anyone view my
  contribution profile". It is disabled until an alias is saved and shown on
  the leaderboard. Beside it, the card lists exactly what is shown and what is
  not (the two lists above, in plain words), and states that turning off the
  alias also turns off the profile.
- A "Copy link" button on the profile page. It copies the canonical URL.

Accessibility and quality:

- The avatar is decorative (the alias is the accessible name), consistent with
  Proposal 043. Use the larger Meshvatar size and the same squircle frame.
- The activity chart has a text summary and a toggled data table, never relies
  on color alone, and respects reduced motion. Axis labels say "UTC".
- Add Storybook stories for each state, alongside `leaderboard.stories.jsx`,
  and use the existing `account-and-results.stories.jsx` conventions.

## Optional follow-up: compare with me

When the viewer is signed in and has their own profile available, show a
"You" column next to the contributor's standing: rank gap, lifetime and
30-day credit gap, and a shared chart axis. This needs no new server surface.
The browser fetches the viewer's own profile through the same endpoint (the
owner check already allows it) and computes the differences locally. Nothing
about the viewer is ever sent to, or visible to, the profile's owner. If the
viewer has no profile, the comparison can still use their private `/account`
figures, because those never leave the browser.

## Security and abuse considerations

- **Impersonation.** An alias such as "Administrator" has no special
  appearance, since the profile carries no role or trust marker. Moderation
  uses the existing suppression path, which now also withdraws the profile.
- **Enumeration.** IDs are random UUIDs and misses are uniform 404s. Signed-in
  owner recognition happens after, and never alters, the visible-to-everyone
  decision.
- **Scraping and aggregation.** Everything exposed is already public or is a
  net aggregate of public totals, so a scraper learns little beyond the
  leaderboard, except per-day and per-week activity and the finds table.
  That is why the consent is separate, and why timestamps are coarse and UTC.
- **Stale caches.** Revocation correctness depends on `no-cache` plus the
  live visibility check. A CDN or proxy in front of the app must honor it.
- **Account deletion and merge.** Deletion removes the alias row and the
  profile snapshot row, and the daily rows must be deleted or reassigned in
  the same step as the ledger. Account merges (see
  `account_merge_audit`) must move or sum the daily rows with the ledger and
  keep the surviving account's consent flag, never the more permissive of the
  two.
- **Data minimization.** The profile snapshot holds only aggregates already
  derivable from the ledger. It adds no new category of personal data.

## Testing

Follow the unified workflow in Proposals 028 and 030.

- **Store unit tests.** Daily upserts for search, validation and adjustments;
  the standing-credit `ranges` definition, including a fully reversed unit;
  backfill resumes after interruption and is idempotent; rank equals the
  leaderboard row for every account in the top N, including tied totals;
  accounts outside the top N get exact ranks; a stale-revision build is
  discarded; invalidation clears the profile tables.
- **Visibility matrix.** For private, public, alias cleared, alias opt-out,
  alias deleted, suppressed, and unknown ID, assert the status, body and
  headers are identical across all non-visible cases and that the owner
  preview works only for the owner. Assert the dependent-consent invariant:
  alias off sets the flag to 0 and re-enabling the alias does not republish.
- **API contract.** Protobuf round trips, golden fixtures shared with the web
  tests (the pattern used for assigned-range fixtures), field bounds, content
  type, `ETag` and `Cache-Control`, and `X-Robots-Tag`.
- **Web tests.** Controller validation rejects malformed profiles (bad
  decimals, over-long lists, a bad UUID, a control character in the alias);
  view tests for every state; leaderboard link appears only when
  `profile_public` is set and anonymous rows never link; the settings toggle
  disabled states.
- **Migration test.** Start from a database created by the current schema and
  verify every existing account is private after upgrade.
- **Browser smoke.** Using the local HTTPS dev environment, sign in as two
  seeded accounts, publish one profile, and view it from the other.

## Rollout

1. **Data and consent.** Add the flag, daily table and backfill, the dependent
   consent rules, the profile snapshot phase, and the store tests. No visible
   change; the endpoint is not registered yet.
2. **API.** Add the read endpoint, the visibility endpoint, the new Protobuf
   fields, and their contract tests, behind a server option that defaults to
   off in production and on in development.
3. **Web.** Add the route, view, settings toggle and links, and stories. Enable
   the option once the privacy copy has been reviewed.
4. **Follow-ups.** Compare-with-me, `/u/:alias` redirects, and a native app
   link.

All steps are additive and independently revertible. Turning the server option
off returns 404 for every profile and hides the links, and leaves the data in
place.

## Alternatives considered

- **Treat the alias opt-in as profile consent.** Simpler, but it publishes
  history and a finds table for everyone who merely wanted a name on the
  leaderboard, retroactively. Rejected.
- **Compute profiles live from the ledger.** Avoids a snapshot table, but
  needs an index on `identity_key`, makes rank expensive for accounts outside
  the top N, and lets the profile disagree with the leaderboard between
  refreshes. Rejected.
- **Store profile rows only for public accounts.** Smaller, but opting in
  would wait for the next refresh and the owner preview would need a second
  code path. The stored data is derivable from the ledger and is gated on
  read, so keeping rows for all contributors costs little. Revisit if the
  contributor count grows by orders of magnitude.
- **Alias-based URLs.** Friendlier but unstable and reusable (see URLs).
  Deferred to a redirect.
- **Sign-in required to view.** Reduces scraping but breaks sharing with
  people who have not joined, which is the main reason to have a profile. The
  leaderboard is already public. Rejected for now.
- **Show the private receipt breakdown publicly.** Rejected as punitive and
  operational (see "Never public").

## Open questions

1. **One switch or two?** Recommendation: two, as proposed, with the profile
   off by default.
2. **Granularity of activity.** Recommendation: UTC days for 30 days and UTC
   weeks for 26 weeks. Weekly-only would be more private and still answers
   "how is B going".
3. **Recency bucket versus last-active date.** Recommendation: bucket.
4. **Is "ranges credited" the right volume measure?** It matches what credit
   rewards. The private `/account` page's "candidate ranges processed" counts
   submitted units, which includes work not yet validated, and the leaderboard
   row reserves optional `processed_ranges` and `max_program_length` fields
   that the public route does not currently fill. Decide which definition the
   product should call "ranges", and use one name on every page.
5. **Sign-in to view.** Recommendation: no sign-in, matching the leaderboard.
6. **Compare-with-me in the first release.** Recommendation: no; ship the
   profile first.
7. **Per-client rate limiting** for unauthenticated ID-keyed reads, if none
   exists today.
8. **Account merge semantics** for the consent flag: recommendation is the
   more restrictive of the two.

## Related proposals

- 018 Browser volunteer search website: leaderboard, aliases and snapshots.
- 022 Program emulator: "Run in emulator" links and untrusted alias text.
- 026 Account roles and trusted contributors: role and trust stay private.
- 027 Database structure improvements: alias uniqueness and account totals.
- 028 and 030 Test workflow and coverage.
- 031 Protobuf application transport.
- 034 Credit allocation and trust: credit and Reliability definitions.
- 035 Product data after job cleanup: the retained winner projection.
- 043 Meshvatar web avatars: avatar seed and frame.
