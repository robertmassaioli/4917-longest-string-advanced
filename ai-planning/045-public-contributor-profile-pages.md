# 045: Public contributor profile pages

## Open questions

None currently identified. All questions from the 2026-12-20 review have been
resolved and are recorded below. The Q numbers are kept because the rest of
the document refers to them.

## Accepted decisions

- **Q1. Introducing existing accounts: no notice period.** The service is
  not live yet, so there are no existing contributors to protect. Every
  account is public from the start unless its owner chooses private.
- **Q2. Accounts without a public alias get a full profile,** headed
  "Unnamed contributor". The pseudonymous avatar is the only identifier
  shown, matching how the leaderboard already lists these accounts.
- **Q3. The private page shows only the avatar and the message** "This
  contributor has asked to keep their profile private." The alias is not
  shown, even when it is public on the leaderboard.
- **Q4. Public activity is shown weekly, for the last 26 weeks.** The service
  not being live changes nothing here: profiles are public by default, so
  most people who view a profile were not invited by its owner. A daily
  chart would reveal routine and approximate time zone. Daily detail can be
  added later as an owner-only view.
- **Q5. "Last active" is a coarse bucket:** today, this week, this month, or
  earlier. It is never a date.
- **Q6. "Ranges" counts every range the contributor has submitted, and the
  profile breaks that total out by status:** validated, being checked,
  under review, and not accepted. These are the four statuses `/account`
  already uses. Only validated ranges earn credit, so the page says so next
  to the breakdown. `/account` and the profile use the same names and the
  same counting.
- **Q7. No sign-in is needed to view a profile,** matching the leaderboard.
- **Q8. "Compare with me" is not in the first release.** It follows using
  the same endpoint.
- **Q9. Add a simple per-client rate limiter to the public routes.** Edge
  limits can be added on top.
- **Q10. When accounts merge, the more restrictive privacy setting wins.** If
  either account was private, the merged profile is private.

**Status:** Implemented
**Created:** 2026-12-20

No implementation changes are included in this document.

## Summary

Add a **profile page** for each contributor so that one
volunteer (user A) can see how another (user B) is going: where B ranks, how
much B has contributed, how active B has been recently, and which programs B
has helped to find. Today the only public view of a contributor is a single
row on the leaderboard, and the only detailed view is the private `/account`
page that shows a volunteer their own numbers.

Profiles are **public by default**. A contributor can make theirs private.
A private profile still has a page, showing only the avatar and the message
"This contributor has asked to keep their profile private." It gives no
other details.

A profile is a read-only, privacy-preserving projection of data the server
already holds. It reuses the existing public identity (alias plus Meshvatar
avatar), the existing contribution ledger and leaderboard snapshot, and the
existing winner projection. It adds one privacy setting, one small daily
rollup table, one new snapshot phase, one public read endpoint, and one web
route.

Profile visibility is a separate setting from the leaderboard alias. Choosing
a name, or no name, does not change whether the profile is public, and making
the profile private does not remove the contributor from the leaderboard.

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

- Let anyone see how a contributor is progressing, unless that contributor
  has chosen to keep the profile private: standing, totals, recent activity
  and best finds.
- Give every contributor a page, so a link from the leaderboard never
  dead-ends. A private page reveals nothing except the avatar.
- Make the profile feel consistent with the leaderboard. The same snapshot
  revision produces the same rank and totals on both pages.
- Make the private setting easy to find, explained in plain words, and
  effective immediately.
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

## What a profile shows

| Section | Content | Source |
| --- | --- | --- |
| Identity | Alias (or "Unnamed contributor", see Q2), Meshvatar avatar, contributing since (month and year), recent activity bucket | Alias store; first daily row; last daily row |
| Standing | Lifetime rank out of N contributors; lifetime total credit split into Search and Validation; last-30-day totals | Profile snapshot rows, same revision as the leaderboard |
| Ranges | Every range submitted, with a breakdown by status: validated, being checked, under review, not accepted (Q6). A note says that only validated ranges earn credit | Read live, using the same counting as `/account` |
| Activity | Credit and ranges submitted per UTC week for the last 26 weeks (Q4) | Daily rollup |
| Finds | Best program per length held by this contributor, flagged when it is a current winner, with "Run in emulator" links and a "shared with N others" count | `readAccount` projection |
| Footer | "As of" snapshot time, and a one-line explanation of how credit is earned | Snapshot |

Recent activity is a coarse bucket (today, this week, this month, earlier),
not a timestamp (see Q5). Times of day are never shown. Day boundaries are UTC and are
labelled as such, so the page does not reveal a contributor's time zone.

A private profile shows the avatar and one line, "This contributor has
asked to keep their profile private." No alias (see Q3), rank, totals,
activity, finds, dates or snapshot time appear, and the API response for it
carries no such fields.

### Never public

These stay private even for a public profile, and the API must have no field
for them:

- Email, name, sign-in provider, account ID, session or IP data.
- Role, administrator capabilities, trusted-contributor status
  (Proposal 026), and the Reliability score and its penalties
  (Proposal 034). These are operational and assurance signals. Publishing
  them would invite gaming and could shame people whose device or network
  merely failed.
- Individual ranges and their prefixes, and credit adjustments or
  reversals as individual events. Only counts per status (Q6) and net credit
  totals appear. Nothing says why a range is under review or was not
  accepted.
- Device check results, speed tests, run configuration, schedules, wake-lock
  or battery behavior, and any exact timestamp.
- The aliases of co-credited contributors on a shared find. A count is shown
  instead, so one person's profile never becomes a roster of others.

## Visibility model

Add a per-account setting, `profile_private`. An account with no setting
row is public, so the default needs no backfill. The service is not live, so
no notice period or staged introduction is needed (Q1). A profile is **fully visible** to others only
when both of these hold at request time:

1. `profile_private = 0`, or no setting row exists.
2. The account is not in `contribution_suppressed`.

The alias plays no part in this. An account without a public alias shows
as "Unnamed contributor" (see Q2).

States:

| State | Who sees what |
| --- | --- |
| Public (default) | Any visitor, signed in or not, sees the full profile. |
| Private | Everyone else sees the private page: avatar and "This contributor has asked to keep their profile private." The owner sees their full profile with the banner "Your profile is private. Others see only your avatar." |
| Suppressed | Everyone, including the owner, sees the same private page as a private profile, so it does not reveal moderation. |
| Unknown or deleted | 404 "profile not found". |

Invariants, enforced in the store inside one transaction:

- **Independent of the alias.** `setAlias` never changes `profile_private`.
  Clearing or withdrawing an alias turns a named profile into an unnamed
  one (subject to Q2). It does not make it private.
- **Private is sticky.** A private choice persists across alias changes,
  sign-ins on new devices, and account merges (see Q10).
- **Suppression wins.** `suppressContributor` makes the profile show the
  private page, whatever the owner's setting.
- **Changes are live.** The read path checks visibility against current
  rows on every request. It does not rely on the snapshot's copy, so
  switching to private takes effect on the next request rather than at the
  next refresh. The existing leaderboard lag for aliases is unchanged and
  out of scope here.
- **Uniform private page.** Private and suppressed profiles return the same
  status (200), body shape, and headers. The response carries only the
  `robohash_id` and an `is_private` marker.

Every leaderboard row, named or not, links to its profile page. A private
profile's link leads to the private page, so no link dead-ends.

Profile pages are noindex (`X-Robots-Tag: noindex, nofollow` on the API and a
robots meta tag on the route). The aliases are pseudonyms, and nothing in the
settings copy promises indexing.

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
-- 1. Privacy setting. A missing row means public. The alias table is not
--    used because accounts without an alias have no row there.
CREATE TABLE IF NOT EXISTS contribution_profile_settings (
  account_id      TEXT PRIMARY KEY,
  profile_private INTEGER NOT NULL DEFAULT 0 CHECK (profile_private IN (0, 1)),
  updated_at_ms   INTEGER NOT NULL
);

-- 2. Daily rollup (profile-schema.ts). Credit is written in the same
--    transaction as each ledger append; ranges when a primary result is
--    submitted. Amounts are TEXT bigints, as in the ledger.
CREATE TABLE IF NOT EXISTS contribution_daily_totals (
  account_id  TEXT    NOT NULL,
  day         INTEGER NOT NULL,         -- whole days since the Unix epoch, UTC
  search      TEXT    NOT NULL DEFAULT '0',
  validation  TEXT    NOT NULL DEFAULT '0',
  ranges      INTEGER NOT NULL DEFAULT 0,   -- ranges submitted that day, any status
  PRIMARY KEY (account_id, day)
) WITHOUT ROWID;

-- 3. Rank and totals for every contributing account, published atomically
--    with the leaderboard snapshot. Visibility is checked at read time,
--    never stored here, so switching to public and the owner's view of a
--    private profile need no refresh.
CREATE TABLE IF NOT EXISTS contribution_profile_snapshot (
  account_id        TEXT PRIMARY KEY,
  lifetime_rank     INTEGER NOT NULL,
  search            TEXT NOT NULL,
  validation        TEXT NOT NULL,
  recent_search     TEXT NOT NULL,
  recent_validation TEXT NOT NULL
);

-- Staging rows for the build, and a small key/value table for one-time
-- migration flags.
CREATE TABLE IF NOT EXISTS contribution_profile_build (
  account_id TEXT PRIMARY KEY, alias TEXT NOT NULL, robohash_id TEXT NOT NULL,
  search TEXT NOT NULL, validation TEXT NOT NULL,
  recent_search TEXT NOT NULL, recent_validation TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS contribution_profile_meta (meta_key TEXT PRIMARY KEY, value TEXT NOT NULL);
```

Supporting indexes: `validation_jobs_by_account (account_id, role)` for the
per-account range counts, and `accounts_by_robohash_id` for resolving a
profile URL.

Notes:

- **Only rank and totals are snapshotted.** The ranges-by-status counts and
  weekly activity are read live on each request. The range counts use the
  same status mapping as `accountContributionSummary` in `local-service.ts`
  (latest primary attempt per range, grouped by validation state), summed
  across campaigns, so the profile always agrees with `/account`. Rank and
  totals always agree with the leaderboard for the same `refreshed_at_ms`.
- The daily `ranges` column counts ranges submitted that day, whatever their
  later status, so the weekly chart shows effort rather than outcomes.
- Day and week buckets are computed in UTC. Weeks start on Monday UTC. Weekly
  figures are summed from daily rows at read time.
- **Backfill.** Existing ledger history is folded into the daily credit
  columns once, synchronously, when the store opens; the meta flag
  `daily_credit_backfill_v1` records completion. Ledger history is small for
  the local runtime and the service is not live, so there is no resumable job
  and no "backfill not ready" state. `validation_jobs` records no submission
  time, so past `ranges` cannot be backfilled; weekly ranges start from the
  release.
- The daily table is the only new write on the hot path: one upsert per
  credited event (in `award` and `adjust`), and one upsert per primary
  submission in `submitValidation`.
- Account merges keep the more restrictive privacy setting (Q10) and sum the
  loser's daily rows into the survivor's.
- Retention: daily rows are kept for the life of the ledger. The API exposes
  26 weeks, which bounds response size.

## Snapshot and rank pipeline

`refreshSnapshot` gains one phase after `rank`:

1. **`profiles`.** Page through `contribution_snapshot_build_accounts`,
   staging alias, avatar seed and totals into `contribution_profile_build`.
   Work is budgeted by the existing `CONTRIBUTION_SNAPSHOT_REFRESH_MAX_EVENTS`
   limit, so a large refresh simply takes more calls.
2. **Publish.** The existing publish step already checks that the snapshot
   revision is unchanged before swapping. It additionally sorts the staged rows
   with the leaderboard's own comparator (`compareTotals`), writes
   `contribution_profile_snapshot` with exact ranks, and clears the staging
   table in the same transaction. A stale build is discarded exactly as the
   top-N build is today.

Consequences:

- Accounts outside the top N now have an exact rank, shown only on their own
  profile, and only when it is visible.
- Cost is one extra pass over the per-account build table per refresh, plus
  one row write per contributor.
- Invalidating the snapshot (`#invalidateSnapshot`, which alias changes
  trigger) also clears the profile tables, so the two can never disagree about
  a revision. Until the next refresh (about a minute), full profiles answer
  503 "not ready", the same as the leaderboard.

## API

Protobuf, in `shared/proto/longest_string/v1/transport.proto`, regenerated with
`shared/generate-protobuf.mjs`. Existing messages gain fields only.
`AccountSessionResponse` gains `bool profile_private = 8`.

```proto
enum ActivityRecency {
  ACTIVITY_RECENCY_UNSPECIFIED = 0;
  ACTIVITY_RECENCY_TODAY = 1;
  ACTIVITY_RECENCY_THIS_WEEK = 2;
  ACTIVITY_RECENCY_THIS_MONTH = 3;
  ACTIVITY_RECENCY_EARLIER = 4;
}
message ProfileWeek {
  uint32 week_start_day = 1;               // Monday, whole UTC days since the epoch
  ContributionTotals credit = 2;
  uint32 ranges = 3;                       // ranges submitted that week, any status
}
message ProfileRangeStatus {
  uint64 validated = 1 [jstype = JS_STRING];
  uint64 being_checked = 2 [jstype = JS_STRING];
  uint64 under_review = 3 [jstype = JS_STRING];
  uint64 not_accepted = 4 [jstype = JS_STRING];
}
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
// A private or suppressed profile, as seen by anyone but its owner, sets only
// robohash_id and is_private. Every other field is left unset.
message ContributorProfileResponse {
  uint64 snapshot_refreshed_at_ms = 1 [jstype = JS_STRING];
  string robohash_id = 2;
  string alias = 3;                        // empty for an unnamed contributor
  bool owner_view_of_private = 4;          // the owner viewing their own private profile
  bool is_private = 5;                     // the private page: avatar only
  bool ranked = 6;                         // false until the account has credit in the snapshot
  uint32 lifetime_rank = 7;
  uint32 ranked_contributors = 8;
  ContributionTotals lifetime = 9;
  ContributionTotals last_30_days = 10;
  ProfileRangeStatus ranges = 11;
  optional uint32 first_active_year_month = 12;   // e.g. 202611
  ActivityRecency recency = 13;
  repeated ProfileWeek weekly = 14;        // exactly 26, oldest first
  repeated ProfileFind finds = 15;         // at most 16, one per length
  uint32 current_winner_count = 16;
}
message SetProfileVisibilityRequest { bool make_private = 1; }
message SetProfileVisibilityResponse { bool profile_private = 1; }
```

Routes, registered in `server/http-api/routes/public.ts`:

| Route | Auth | Behavior |
| --- | --- | --- |
| `GET /api/v1/contributors/:robohashId/profile` | None. A session cookie is read only to recognize the owner. | 200 full profile when visible, or when the caller owns it and it is not suppressed (`owner_view_of_private = true` if private). 200 private page for private and suppressed profiles. 404 `profile not found` for unknown and deleted IDs. 400 for a malformed ID. 429 when the client is over the read limit. 503 until the first snapshot is published, except that the private page never waits on it. |
| `POST /api/v1/account/profile-visibility` | Signed-in account, same origin | Sets the privacy setting. Returns the effective state, which stays private while the account is suppressed. |

HTTP details:

- `Cache-Control: no-store, private`, as for every other API response, and
  `X-Robots-Tag: noindex, nofollow`. Shared caches never retain a profile
  after its owner makes it private.
- The private-page response is identical for private and suppressed
  profiles. The 404 response is identical for unknown and deleted IDs.
- Treat the alias as untrusted text, as Proposal 022 already requires, and
  validate the ID with the same UUID v4 pattern the web app uses.
- Rate limiting (Q9): a fixed-window limiter per client, 120 reads a minute by
  default (`profileReadsPerMinute`). Forwarded client addresses are trusted
  only behind an HTTPS public origin; otherwise the socket address is used.
- `finds` come from `readProfileFinds(accountId)` in the winner read store,
  which wraps `readAccount` (and so honors suppression) and adds
  `current_winner` and `shared_with_others` (other distinct contributors)
  without returning any other account's identity.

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
| #7 of 212      | 1,482 credits  | 96 credits     | 1,420     |
|                | S 1,100 V 382  | S 70  V 26     | submitted |
+----------------+----------------+----------------+-----------+
| Ranges by status                                              |
|  [=========== validated 1,310 ===========][chk 92][r 12][x 6] |
|  Only validated ranges earn credit.                           |
+--------------------------------------------------------------+
| Activity (UTC), last 26 weeks   [ Credit | Ranges ]           |
|  ▁▂▂▅▇▃▁▁▂▆▇▇▅▂ ...        (data table available)             |
+--------------------------------------------------------------+
| Finds                                                         |
|  Length | Output  | Program    | Status          |            |
|   9     | 312     | 3A…F       | Current winner  | Run ↗      |
|   8     | 190     | 91…0       | Shared with 2   | Run ↗      |
+--------------------------------------------------------------+
| As of 20 Dec 2026, 13:40 UTC. Credit is earned by validated   |
| work.                                                         |
+--------------------------------------------------------------+
```

An HTML mock-up of the public page, the private page and the owner's view
accompanies this proposal: `ai-planning/contributor-profile-designs.html`.

States: loading; ready; **private** (avatar in the usual frame and "This
contributor has asked to keep their profile private.", with a link back to
the leaderboard and nothing else); **not found** ("This profile does not
exist"); not ready (snapshot pending, with retry); error (with
retry). When the owner views their own private profile, the page adds a
banner: "Your profile is private. Others see only your avatar. Make it
public in Account."

Entry points:

- Every leaderboard row links its alias (or its avatar, for an unnamed row)
  to the profile page.
- Current-winner and winner lists link each contributor alias to the profile
  page the same way.
- The account menu and `/account` page gain "View my profile".
- `/account` gains a profile privacy card next to the alias settings, with a
  checkbox, "Keep my profile private", unchecked by default. The card lists
  exactly what a public profile shows and what it never shows (the two lists
  above, in plain words), and says what a private page shows: only the
  avatar and a short message. It states that the alias and this setting are
  independent.
- A "Copy link" button on the profile page. It copies the canonical URL.

Accessibility and quality:

- The avatar is decorative (the alias is the accessible name), consistent with
  Proposal 043. Use the larger Meshvatar size and the same squircle frame.
- The activity chart has a text summary and a toggled data table, never relies
  on color alone, and respects reduced motion. Axis labels say "UTC".
- Add Storybook stories for each state, alongside `leaderboard.stories.jsx`,
  and use the existing `account-and-results.stories.jsx` conventions.

## Optional follow-up: compare with me

See Q8 for whether this ships in the first release. When the viewer is
signed in and has their own profile available, show a
"You" column next to the contributor's standing: rank gap, lifetime and
30-day credit gap, and a shared chart axis. This needs no new server surface.
The browser fetches the viewer's own profile through the same endpoint (the
owner check already allows it) and computes the differences locally. Nothing
about the viewer is ever sent to, or visible to, the profile's owner. If the
viewer has no profile, the comparison can still use their private `/account`
figures, because those never leave the browser. Comparison is never offered
against a private profile, because there is nothing to compare.

## Security and abuse considerations

- **Impersonation.** An alias such as "Administrator" has no special
  appearance, since the profile carries no role or trust marker. Moderation
  uses the existing suppression path, which now also withdraws the profile.
- **Enumeration.** IDs are random UUIDs. The private page tells a visitor
  that an ID belongs to an account, which a 404 does not. That is acceptable
  because the leaderboard already exposes these IDs for its listed
  contributors, and an unlisted UUID cannot practically be guessed.
  Signed-in owner recognition happens after, and never alters, the
  decision about what everyone else sees.
- **Scraping and aggregation.** Everything exposed is already public or is a
  net aggregate of public totals, so a scraper learns little beyond the
  leaderboard, except weekly activity and the finds table. Because profiles
  are public by default, activity is kept coarse and in UTC (see Q4 and
  Q5), and public reads are rate-limited (Q9).
- **Stale caches.** Making a profile private takes effect only through
  `no-cache` plus the live visibility check. A CDN or proxy in front of the app must honor it.
- **Account deletion and merge.** Deletion removes the alias row, the
  privacy setting row and the profile snapshot row, and the daily rows must be deleted or reassigned in
  the same step as the ledger. Account merges (see
  `account_merge_audit`) must move or sum the daily rows with the ledger. For
  which privacy setting survives, see Q10.
- **Data minimization.** The profile snapshot holds only aggregates already
  derivable from the ledger. It adds no new category of personal data.

## Testing

Follow the unified workflow in Proposals 028 and 030.

- **Store unit tests.** Daily upserts for search, validation and adjustments;
  the four range-status counts match `accountContributionSummary` for the
  same account, including a range retried after rejection;
  the credit backfill runs once and is idempotent; rank equals the
  leaderboard row for every account in the top N, including tied totals;
  accounts outside the top N get exact ranks; a stale-revision build is
  discarded; invalidation clears the profile tables.
- **Visibility matrix.** For public, private, suppressed, unnamed, alias
  cleared, alias withdrawn, deleted, and unknown ID, assert the status, body
  and headers. Private and suppressed must be byte-identical private pages
  with no fields beyond `robohash_id` and `is_private`. Unknown and deleted
  must be identical 404s. The owner's full view of a private profile must
  work only for the owner. Assert that alias changes never change
  `profile_private`.
- **API contract.** Protobuf round trips, golden fixtures shared with the web
  tests (the pattern used for assigned-range fixtures), field bounds, content
  type, `Cache-Control`, and `X-Robots-Tag`.
- **Web tests.** Controller validation rejects malformed profiles (bad
  decimals, over-long lists, a bad UUID, a control character in the alias);
  view tests for every state, including the private page and the owner
  banner; every leaderboard row links, including unnamed rows; the privacy
  card's copy and toggle.
- **Migration test.** Start from a database created by the current schema and
  verify that every existing account is public after upgrade (Q1).
- **Browser smoke.** Using the local HTTPS dev environment, sign in as two
  seeded accounts, view one's public profile from the other, make it
  private, and confirm that the other now sees only the avatar page.

## Implementation status

Implemented in `codex/continue-webgpu-next`:

- Store: `contributor-profile.test.ts` (public default, unnamed contributor
  and rank parity, private/owner/suppressed reads, daily credit and one-time
  backfill, range status and weekly submitted ranges, merge behavior).
- API: `contributor-profile-api.test.ts` (public, unnamed, private,
  suppressed-equals-private, 404, 400, noindex and cache headers, visibility
  endpoint with 401 and same-origin checks, session `profile_private`, rate
  limit, SPA route).
- Web: `contributor-profile.jsx` (page, private page, owner banner, loading,
  not-found, not-ready and error states, privacy card),
  `contributor-profile.stories.jsx`, and controller tests in
  `controllers/contributor-profile.test.js`. Leaderboard rows, current-winner
  contributors and the account menu link to profiles.

Not done, compared with the plan below: the golden Protobuf fixtures shared
with the web tests, the two-account browser smoke test (instead, seeded profiles
were viewed as a guest, and one signed-in account turned the privacy toggle on
and viewed its own private profile), and the production server option in Rollout step 2.
The service is not live, so profiles are enabled wherever the API runs.

## Rollout

1. **Data and privacy.** Add the privacy setting table, the daily table and
   backfill, the profile snapshot phase, and the store tests. No visible
   change; the endpoint is not registered yet.
2. **API.** Add the read endpoint, the visibility endpoint, the new Protobuf
   fields, and their contract tests, behind a server option that defaults to
   off in production and on in development.
3. **Web.** Add the route, the views (including the private page), the
   privacy card, links, and stories. Enable the option once the privacy copy
   has been reviewed.
4. **Follow-ups.** Compare-with-me, `/u/:alias` redirects, and a native app
   link.

All steps are additive and independently revertible. Turning the server option
off returns 404 for every profile and hides the links, and leaves the data in
place.

## Alternatives considered

- **Private by default, with an explicit opt-in.** This was the original
  draft. It is the most protective option, but most contributors would never
  find the setting, so profiles would rarely exist and a leaderboard link
  would usually dead-end. Rejected in favor of public by default with an easy
  private setting.
- **Tie profile visibility to the alias opt-in.** This would mean fewer
  settings, but it couples two different choices: a contributor may want a
  name without a history, or a history without a name. Rejected.
- **Return 404 for private profiles.** This hides whether an ID is an
  account, but every leaderboard row would then need to know whether to
  link, and a link would vanish when its owner switched to private. A
  minimal private page is friendlier and reveals only the avatar. Rejected.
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
