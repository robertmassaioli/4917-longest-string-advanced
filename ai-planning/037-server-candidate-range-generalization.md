# 037: Generalize candidate ranges before browser allocation

## Decisions

The background inventory worker, ready full-range queue, and administrator
control are implemented. Q1–Q5 are decided. Q6's accepted initial operating
assumption is implemented with one durable evaluator slot per shared local
database and a bounded per-attempt timeout. The initial target of 100 is a
default, not a validated capacity requirement.

### Q1. Should the first implementation generalize only fully untouched nine-cell suffixes?

**Why it matters:** The C region generalizer can describe internal free cells,
but the web API currently requires complete contiguous nine-nibble leases.
Skipping a partial family would require partitioning one candidate range into
multiple smaller assignments or representing non-contiguous coverage.

**Worked example:** The representative accesses cell 9 but not cells 7–8 or
10–15. The family where cell 9 remains zero may generalize across many IDs,
but the entire aligned prefix range is not one execution-equivalent block.

**Options:**

- **A — Require all nine suffix cells to be untouched.** Skip the complete
  aligned range only when bits 7–15 are all clear; otherwise lease the entire
  range. This is simple, exact, and preserves the current range contract.
- **B — Partition around accessed suffix cells.** Recursively generate
  disjoint fixed/wildcard subfamilies, then define a new API and accounting
  contract for non-contiguous or smaller browser work.

**Recommendation: A.** It delivers the requested screening behavior with a
single sound condition and no lease protocol change. Consider B only after
measuring how much additional work internal wildcard families would remove.

**Decision (Robert, 2026-12-13): A accepted.** The first implementation will
generalize a full range only when all nine suffix cells (bits 7–15) are
untouched. If any suffix cell is accessed, lease the complete range to a
browser; do not partition it into smaller or non-contiguous assignments.

### Q2. How should a screened family affect exhaustive-search results?

**Why it matters:** A family may be equivalent to its representative without
being a winner, and a represented family may contain concrete programs at
several effective lengths.

**Worked example:** For the fixed prefix `1100000`, the all-zero nine-nibble
suffix represents the effective length-2 program `11`. If every suffix cell
is untouched, any suffix variant has the same output. Nonzero suffix variants
also represent longer effective lengths and must be compared with the winner
baseline for each such length.

**Options:**

- **A — Apply the representative score to every represented effective
  length.** Record the all-zero suffix at its canonical effective length;
  derive exact counts and candidate-ID predicates for longer lengths, compare
  the unchanged score with each length's winner baseline, and apply the
  existing rule that outputs of 15 characters or fewer are not winners for
  program lengths of at least 7. Store winning family membership compactly so
  counts, minimum IDs, and paged winner identities remain exact without
  expanding billions of IDs.
- **B — Skip only families already proven unable to affect any published
  result.** Retain coverage and exact outcomes, but defer a generalized winner
  store. This restricts useful skips until per-length incumbents are established
  and requires a sound proof that no member can tie or improve any result.

**Recommendation: A.** It makes the server's coverage complete and independent
of allocation order. Do not mark a family covered until its outcome has been
aggregated under the existing result contract.

**Decision (Robert, 2026-12-13): A accepted.** Evaluate the representative
once with the nine suffix nibbles set to zero. If the exact access trace proves
the suffix untouched, use that output score for every effective length
represented by suffix variants. Keep the all-zero candidate at its actual
trimmed effective length (length 2 in this example); for every longer length,
compare the same score against that length's incumbent. For lengths at least
7, do not retain winners when the output is 15 characters or shorter. Coverage
and outcome counts still include those candidates. Represent tied winning
families compactly, with exact counts and paging, rather than writing each
candidate ID as a row.

### Q3. Which evaluator should run the access trace on the local server?

**Why it matters:** The server must use exactly the same machine semantics as
browser workers and replay validation or a skipped family could be classified
differently from client work.

**Worked example:** The browser and a TypeScript trace disagree about an
indirect write to cell 12. A server-side skip would remove every suffix
assignment even though the browser would execute different programs.

**Options:**

- **A — Reuse the Node-compatible C++ WASM export.** Call the existing
  `i4917_evaluate_candidate_with_accesses` from bounded worker threads and
  identify each result with its evaluator build ID and semantics revision.
- **B — Port access tracking to TypeScript.** This avoids WASM worker setup
  but creates a second execution implementation that must remain in exact
  parity.

**Recommendation: A.** The existing exported ABI is already used by the
browser Generalize page and is built for Node by the runtime. Keep the C++
machine as the source of truth; use TypeScript only for range policy and
database transactions.

**Decision (Robert, 2026-12-13): A accepted.** The background server
generalizer will call the Node-compatible C++ WASM export in a bounded,
terminable worker. This is distinct from the web-based range solver: that
solver runs in the browser and may use browser WASM or WebGPU; WebGPU is not a
server evaluator. The web-based solver uses WASM/WebGPU only, with no native
Metal path.

### Q4. What should the initial ready-range target and allowed values be?

**Why it matters:** The ready-range target is administrator-configurable.
Its scope, default, accepted range, and behavior when lowered determine how
campaign inventory is isolated and how quickly excess inventory drains.

**Worked example:** A campaign has 100 ready ranges and its administrator
lowers the target to 10. The service keeps those ranges available to lease and
does not claim more screening work while ready inventory plus reserved
screening slots meets or exceeds 10. Once the combined count drops below 10,
background replenishment resumes toward the new target.

**Options:**

- **A — Per-campaign target, default 100, bounded from 10 to 10,000.** Count
  the inventory defined below and refill on any deficit. Keep disabling the
  feature separate from the target value. This is easy to explain and
  isolates campaigns.
- **B — Deployment-wide target with campaign shares.** Configure a single
  target and a scheduling/share policy on the admin screen. This bounds total
  inventory directly but needs an additional fairness policy.
- **C — Allow a per-campaign zero target as replenishment pause.** Otherwise
  use A. Existing ready work remains leaseable; an empty queue returns waiting.
  This gives operators a pause control but adds a behavior to document and test.

**Recommendation: A.** Show the target beside actual inventory; the target
is not a promise that the specified number of ranges will remain available
during bursts or exhaustion.

**Decision (Robert, 2026-12-13): A accepted.** Store a per-campaign target,
defaulting to 100, and accept only integers from 10 through 10,000 inclusive.
When an administrator lowers the target below ready inventory, do not discard
or invalidate any ready ranges. Stop claiming additional screening work while
`ready_count + reserved_screening_slots >= target`; let existing claims settle
and continue leasing the excess inventory. Resume replenishment only after
ready inventory plus outstanding reservations falls below the new target.

### Q5. Should dispatch pause also stop background replenishment?

**Why it matters:** The existing dispatch control blocks new assignments.
It does not define how the new worker should behave while dispatch is paused.

**Worked example:** An administrator pauses a campaign to investigate an
accounting anomaly. Continuing screening may advance its frontier and publish
more family coverage; stopping screening leaves ready inventory below target
until dispatch resumes.

**Options:**

- **A — Pause new screening claims as well as dispatch.** Let already claimed
  bounded evaluations settle transactionally; retain all ready ranges and
  coverage. Resume replenishment on resume.
- **B — Continue replenishment while dispatch is paused.** Pause controls
  volunteer assignment only. Provide clear worker status so the continuing
  campaign activity is visible.

**Recommendation: B.** It keeps campaign coverage and ready inventory moving
while the administrator temporarily stops volunteer assignments. The admin
screen must distinguish dispatch-paused state from a stopped or unhealthy
screening worker.

**Decision (Robert, 2026-12-13): B accepted.** Dispatch pause blocks new
volunteer assignments only. The background generalizer continues screening
and replenishing toward the configured target, subject to its normal resource
limits and target rules.

### Q6. What if screening is unusually slow or client demand exceeds refill?

**Why it matters:** The target is a buffer, not a promise that the queue can
never run empty. This concern is about temporary assignment latency and keeping
screening work from blocking the service; it is not about searching all
`16^9` candidates before a lease. The server evaluates one canonical
representative for a prefix. If its exact access trace proves all nine suffix
cells untouched, it accounts for and skips the entire range. Otherwise it
places that complete range in ready inventory for a browser.

**Worked example:** If clients consume ready ranges faster than the worker
produces them, the ready count falls to zero and a request returns `waiting`.
The worker continues from its durable frontier and fills inventory; no range
is lost and the request path still does not run an evaluator. This is a useful
signal that demand exceeds refill rate, not a correctness failure. The initial
expectation is that screening one representative is quick. The reported fact
that a full length-7 search takes under 10 seconds supports that expectation,
but is not a strict per-representative bound: an individual candidate can
follow a longer execution path.

**Other risk:** A pathological representative could take unusually long, or
screening CPU use could affect APIs and winner replay. This is why screening
runs in an isolated worker outside database transactions and has a hard
per-attempt termination bound. A timed-out or failed trace becomes a full
ready browser range, so screening cannot stall campaign coverage indefinitely.
The timeout protects against a stuck attempt; it is not a target refill SLA.

**Decision (Robert, 2026-12-13):** Start with one isolated screening worker
per shared local database and the existing bounded claim policy. Assume normal
representative evaluations are fast; do not add adaptive parallelism or
require the ready queue to remain full under peak demand. A temporary empty
queue and `waiting` responses are acceptable. Measure basic representative
latency, ready depth, wait duration, CPU use, and API responsiveness. If the
queue repeatedly drains or screening affects service responsiveness, use those
measurements to decide whether to optimize the evaluator or add bounded
workers. The implementation terminates each evaluator after 15 seconds and
falls back to the full browser range.

**Status:** Implemented in the local service
**Created:** 2026-12-11
**Updated:** 2026-12-13

## Goal

Keep a durable inventory of complete length-16 candidate ranges ready for
browser allocation. A persistent background worker, supervised by the service
and resumed after restart, screens new campaign work independently of lease
requests. For each new range, run the canonical evaluator on its representative:
its fixed seven nibbles followed by nine zero nibbles. Use the evaluator's access generalizer
to determine whether changes anywhere in the nine-nibble suffix can affect
execution. If the complete suffix is proven irrelevant, account for the range
on the server and do not send billions of equivalent candidates to a browser.
If the proof does not cover the entire suffix, queue the complete range for
a client. A lease request consumes already prepared inventory immediately;
it does not run the evaluator or scan prefixes while the caller waits.
Administrators can change the desired ready-range inventory on the Campaign
operations screen. The suggested initial target is 100 ranges (see Q4).

The goal is safe exhaustive-search coverage and reduced volunteer work. A
generalized range must be recorded and included in result accounting; it must
not be silently discarded just because its representative is not currently a
winner.

## Implemented architecture and migration notes

The settled request is to screen/generalize campaign work in the background,
keep a configurable supply of **ready full candidate ranges**, and expose the
target in an administrator screen. One range currently contains
`16^9 = 68,719,476,736` candidate IDs; 100 ranges represent
`6,871,947,673,600` candidate IDs. The target counts ranges, not IDs, screening
attempts, generalized families, active leases, or validation replay jobs.
No queue can guarantee immediate work when empty, paused, exhausted, or when
an account is ineligible. The fast-path requirement is that an eligible request
with available inventory leases without waiting for screening.

Implemented behavior:

- [`shared/domain.ts`](../shared/domain.ts) fixes seven prefix nibbles and nine
  suffix nibbles, requires one complete aligned length-16 range, and groups
  complete tied winner IDs by effective program length.
- [`local-service.ts`](../web/local/src/server/local-service.ts) runs the
  prepared-inventory allocation mode for length-16 campaigns. Lease requests
  prioritize validation work and ready ranges, then return `waiting` while the
  durable screening frontier or claims can still produce work. Screening
  reservations, target checks, compact generalized coverage, exact family
  aggregates, winner updates, and target audit writes use short immediate
  transactions. Existing non-length-16 campaign behavior remains unchanged.
- [`candidate-screening-supervisor.ts`](../web/local/src/server/candidate-screening-supervisor.ts)
  owns the background loop. The database enforces one active evaluator claim
  across all campaigns and connections. It polls durable state, refills
  immediately after progress, and backs off for at least one second when no
  claim is available. The worker thread runs the Node-compatible C++ WASM
  access-trace export and is terminated on timeout or shutdown.
- [`admin.ts`](../web/local/src/server/http-api/routes/admin.ts) exposes the
  campaign inventory summary, versioned target update, compact coverage pages,
  and candidate paging behind `campaign.manage`. The Campaign operations page
  shows ready depth, deficit, screening status and latency, target, generalized
  range/candidate totals, active claim age, timeout count, and recent error.
  Target changes require a reason and are audited atomically.
- [`runtime.ts`](../web/local/src/server/runtime.ts) starts the screening
  supervisor independently of lease traffic and stops it before closing the
  durable service. Startup recovers expired claims; the poll loop repairs lost
  in-memory wakeups.

For databases created before this feature, `campaigns.next_id` is preserved as
the generation frontier. Historical ranges that were previously assigned or
skipped are not replayed or falsely added to the new exact generalized totals;
the prior schema did not persist enough per-range provenance to reconstruct
those outcomes safely. New screening from the existing frontier is fully
accounted. A future reconciliation tool may classify older campaign history
from retained assignments and verified submissions.

## Findings from the C implementation

The C/C++ implementation is a native search tool, not a server/client
allocator. Its `search` command has three relevant modes:

1. The default repeat-trigger mode simulates candidates cheaply and compares
   adjacent results. When two adjacent candidates have the same termination,
   step count, and output length, it traces the next representative and skips
   the contiguous untouched suffix that the trace certifies.
2. `search --generalize-cursor` traces every cursor representative. It uses the
   access mask to skip a contiguous untouched suffix and resumes at the next
   fixed-prefix value. This is the closest match to screening each aligned
   candidate range before dispatch.
3. `search --generalize` builds regions over all free memory cells. It traces a
   representative, fixes free cells that the trace touched, and recursively
   partitions the remaining non-equivalent regions. This can use internal
   wildcards as well as suffix wildcards, but it is not directly compatible
   with the web allocator's requirement to lease complete contiguous nine-
   nibble ranges.

The C access mask marks instruction fetches, semantically used operands,
indirect reads and writes, and the full cycle footprint. When tracing cannot
reliably finish, the C implementation marks all cells as accessed, which
prevents generalization. Its correctness therefore depends on the canonical
trace being complete and on treating an unknown mask as “do not skip”.

The web app builds the same C++ machine for two runtimes. The server-side
generalizer uses the Node-compatible WASM export
`i4917_evaluate_candidate_with_accesses`, which returns termination, steps,
output score, and the 16-cell access mask. The browser's **Generalize** page
also uses the browser WASM build; the live web solver may use browser WASM or
WebGPU. WebGPU is client-only and is not part of server screening. The local allocator currently uses
`generalizeCertifiedSuffixRange`, which recognizes a few Lean-checked shapes;
it does not dynamically run the access generalizer for each prefix.

The C/C++ search CLI is not a distributed client/server allocator. Its
`search --generalize-cursor` mode demonstrates the desired dynamic technique:
trace one representative, count consecutive unaccessed nibbles at the end of
memory, account for the contiguous equivalent family, update aggregate winner
counts, and advance the cursor over the family. The web allocator does not yet
use that mode or its access-trace logic.

## Example: prefix `1100000`

The representative for this aligned range is `1100000000000000` (decimal
candidate ID `1224979098644774912`). Running the canonical access-tracking
evaluator returns a halt after three steps, zero output characters, and access
mask `0x0007`: cells 0, 1, and 2 are accessed; cells 3–15 are not. The
generalized pattern is:

```text
1 1 0 * * * * * * * * * * * * *
```

This class has `16^13` members. The candidate range in the live-run UI is the
`16^9` subset formed by varying cells 7–15, so every candidate in that range
has the representative's outcome. The family scores zero and cannot displace
an existing positive winner, but the server must still record its exact
coverage and aggregate outcome before marking the claimed range complete.

The current certificate rules do not match this prefix: they cover a leading
zero, a leading nibble 1–7 followed by zero, and the `8000000` prefix. Here the
first two nibbles are `11`, so the second-nibble-zero rule does not apply. The
allocator therefore falls through and leases this range to the browser. This
is the concrete gap this proposal addresses.

## Recommended behavior

For each aligned 16^9 candidate range, define:

```text
representative = seven-nibble prefix ++ 000000000
range          = [prefix_id × 16^9, (prefix_id + 1) × 16^9)
suffix_mask    = bits 7 through 15 of the representative access mask
```

1. Evaluate the representative using the canonical Node WASM machine and its
   access-tracking export. This must use the same semantics revision and
   evaluator build ID as browser work and result replay.
2. Skip handing out the whole range only when the evaluation is exact, the
   outcome is a completed halt or a soundly detected exact-state cycle, and
   `suffix_mask == 0`. Treat step-limit/error outcomes as inconclusive. For a
   supported complete trace, the mask establishes that all nine leased cells
   are untouched. Every suffix assignment then has the same execution and
   outcome; only halted outcomes participate in winner scoring.
3. Record the generalized family as covered, with the representative ID,
   half-open range bounds, termination, score, steps, access mask, evaluator
   build ID, semantics revision, and generalizer version. Include its exact
   represented candidate count in campaign totals and feed the representative
   outcome into winner aggregation.
4. If any suffix bit is accessed, evaluation errors, the mask is invalid, or
   the evaluator cannot finish within its screening budget, do not generalize
   the range. Make the entire original aligned range available to a browser.
   Never split a lease or silently issue a shorter range in this change.
5. Apply background screening to every newly reached aligned range, including
   ranges after a restart. Existing checked proof rules may remain a bounded
   worker fast path, but both paths must produce durable coverage and exact
   accounting before completing a skip. These rules can span millions of
   aligned ranges; do not turn that into millions of rows or one unbounded
   transaction. Keep compact disjoint proof spans and exact aggregate counts,
   while dynamic trace records cover one aligned range each. Distinguish the
   proof span size from the number of leaseable ready ranges.

Access-mask absence proves execution equivalence, not winner status by itself.
For a halted family, compare its score with the best score for every effective
program length represented. Cyclic families add exact non-halting outcome
coverage, not winners. Preserve per-length counts and the complete tied winner
identities, including the least ID; counts plus a single representative do not
satisfy the current complete-winner contract. If storage/read models cannot
express this family compactly and reproduce that contract, extend them before
marking the range complete (Q2). Do not expand billions of IDs in a transaction.

For one complete seven-plus-nine range, the zero suffix contributes one
candidate at the representative's actual trimmed effective length (at most
seven). For each length `L` from 8 through 16, exactly
`15 × 16^(L - 8)` suffix assignments have effective length `L`; these counts
plus the representative sum to `16^9`. Length 8 is included because the first
variable suffix nibble can be nonzero and the domain's effective-length rule
trims zero padding from the low-order end. The requested examples of lengths
9 and 10 are included as well. Apply the score threshold and per-length
incumbent comparison independently to each length. Use the partition for
exact family accounting and derive each length's winning IDs/minimum from its
predicate rather than assigning the zero-suffix ID to every length. A compact
proof span covering multiple prefixes needs the corresponding exact partition
over its larger bounds.

For a range in which the seven-nibble prefix is `8000000`, for example, the
representative is `8000000000000000`. If its exact trace confirms that cells
7–15 are never read or executed, the server can cover the whole `16^9` family
as the same one-character result. It must still record that represented
result and compare it against the current incumbent; it is not enough to move
the allocator cursor past the range.

## Background inventory and replenishment

The recommended policy below assumes Q4 A; the queue and admin control are
required regardless of the selected scope. Persist the target with the
campaign, together with a settings version and who changed it. Start the
supervisor on service startup and run it without volunteer requests. Wake on
startup, a committed lease/requeue, and a target/dispatch change; use a bounded
periodic poll as a durable fallback when an in-memory wakeup is lost. Sleep or
back off while full or after infrastructure failures; do not spin on an empty
or fully generalizable campaign.

Define `ready_count` as the number of distinct, unleased, full aligned ranges
available for a new primary assignment under the campaign's evaluator identity.
It includes reusable primary inventory but excludes active/expired leases
until recovered, screening claims, completed families, submitted/accepted work,
review-held ranges, and replay/tie-break jobs. Count ranges in a stored
multi-range ready interval by exact width divided by `16^9`, not by row count.
An account's eligibility is checked at allocation; campaign inventory does not
guarantee that any specific account can accept it. Display validation queue
counts separately and preserve their current assignment priority and account-
distinctness rules. A validation role must not masquerade as fresh coverage or
cause its range to be counted again toward the target.

The recommended low-water rule is **any deficit**: when `ready_count < target`,
replenish toward the target and stop claiming virgin work when
`ready_count + reserved_screening_slots >= target`. Each active claim reserves
at most one future ready-range slot. Generalizing a range consumes no ready
slot after completion, so continue beyond as many generalized ranges as needed
to build the requested inventory. Do bounded batches and yield between them;
coverage progress is useful even if no browser work exists in a long span.
This policy has no additional configurable low-water setting. Lower-water
hysteresis can be considered later if measured wakeup costs justify it.

Leasing one range from an inventory of 100 makes the observable ready count 99
and wakes replenishment. Raising the target wakes the worker without a
restart. Lowering it stops new claims while ready inventory plus reserved
screening slots meets or exceeds the new target; retain already prepared work
and allow bounded in-flight claims to settle. Resume claims only after that
combined count falls below the new target.
Returned primary work may also exceed the target. The target is a high-water
planning goal, not permission to discard ranges or invalidate leases. At
campaign-end, stop claiming and expose the remaining inventory plus exhaustion
state; an unfillable target is not an error by itself. Dispatch pause blocks
new leases but does not pause screening or replenishment (Q5 B).

## Transactional allocation and recovery

### Durable state and frontier ownership

The background generator becomes the sole owner of virgin-prefix advancement.
Lease requests must stop falling through to the current synchronous proof loop
or unscreened `next_id` allocation once this mode is active. Define
`campaigns.next_id` as the **generation frontier**, not a completed-coverage
counter. Advancing it reserves work durably; campaign completion is derived
from terminal coverage and all outstanding work, never from this frontier alone.

For each aligned range, the durable coverage partition must identify exactly
one state: unclaimed beyond the frontier, screening, ready for primary work,
client work/validation, or generalized terminal coverage. Existing validation
roles may intentionally evaluate the same range under their separate role
contract; they are not duplicate primary allocation. Use a unique campaign/
range identity and guarded transitions that prevent overlap between primary
inventory, dynamic family records, proof spans, and existing assignments.
Use exact integer arithmetic and decimal-string IDs through the exclusive
`2^64` endpoint; SQLite text ordering is not numeric range ordering.

1. **Claim, in a short immediate transaction.** Re-read the persisted target,
   ready count, global screening capacity, frontier, and campaign identity.
   Dispatch pause does not block screening claims; it blocks only new volunteer
   assignments (Q5 B). Reserve at most the available deficit. Atomically persist
   the exact full-range screening claim and advance the frontier over it.
   Store owner, attempt/fencing token, bounded claim expiry, evaluator identity,
   and retry/failure state. The frontier must never move without a durable
   record of the work it has passed. Compact checked proof-span processing may
   advance it farther only when its coverage/accounting is committed together.
2. **Evaluate outside the transaction.** Run the synchronous access-trace call
   in a terminable isolated worker with the Q6 bounds. Do not block the API
   event loop or keep a SQLite write lock during evaluation. A worker thread
   or child process must actually be terminable; timing out a promise does not
   stop synchronous WASM. Do not assume the existing resumable replay ABI also
   preserves an access-trace checkpoint.
3. **Finalize, in a short immediate transaction.** Match the live claim token
   and campaign evaluator identity, then atomically choose one outcome:
   **generalized** persists coverage, exact family accounting, and the terminal
   state; **needs browser work** inserts the full ready range and removes its
   screening reservation. Only one completion may change state. A late,
   duplicate, or fenced result has no effect. No range can be both ready and
   generalized. Missing family accounting support falls back to ready work;
   an accounting commit failure rolls the entire transition back.
4. **Lease, in the existing short allocation transaction.** Honor pause,
   queued validation-role priority, account/reliability limits, and idempotency
   first. Atomically consume one full ready range and persist the assignment,
   lease generation/token/expiry, validation state, and request mapping. Two
   callers cannot consume the same ready range. Retry of the same logical
   request returns the existing outcome under the current request/tombstone
   contract, without consuming more inventory or advancing the frontier.
   Wake replenishment only after commit. If inventory is temporarily empty,
   return the existing `waiting` outcome and wake the worker; do not evaluate
   inline. Return `exhausted` only when the frontier is at the domain end and
   no screening claims, ready/returned work, active primary work, or pending
   validation can yield future assignments. Existing browser waiting/backoff
   behavior must be verified against this new normal starvation case.

### Failure, restart, and concurrency

Claims and inventory survive service shutdown/restart. On startup recover only
expired/abandoned claims using a guarded token change. Recommended bounded
failure behavior is to fence and terminate a timed-out/crashed evaluator and
convert that claim to a full ready range once; do not retry a pathological
representative indefinitely. A process crash between claiming and evaluating
uses the same recovery transition after claim expiry. If the database cannot
commit fallback, keep the durable claim and retry storage with backoff; never
advance or discard it in memory. Old worker results cannot overwrite recovered
ready work. A transient wakeup loss is repaired by polling durable state.

Use a shared database claim/concurrency bound across service instances, not
just a per-process semaphore. Conditional claim/finalize/lease transactions
must remain correct if multiple supervisors or allocators overlap. Count
reserved claim slots while checking the target to bound ordinary overshoot;
returns and an administrator lowering the target are explicit exceptions.
Stop accepting claims during graceful shutdown, settle or terminate bounded
in-flight evaluation, and leave unresolved claims recoverable. Resource limits
must leave API and replay capacity available (Q6).

Campaign/build identity is immutable for a claim and its ready range. A stale
or mismatched result never marks coverage complete. Do not lease ready inventory
under a different semantics/build identity; quarantine incompatible inventory
until explicitly reconciled rather than resetting its frontier. If dynamic
screening is disabled or unavailable, the supervisor may queue full ranges as
inconclusive under the same durable claim protocol. Preserve safe proof checks
only with the required accounting; do not enable the old request-time path as
an uncoordinated second cursor owner.

Migration must preserve existing assignments, returned inventory, and already
advanced deterministic proof spans. Reconstruct prior proof coverage only from
checked rules and evidence that distinguishes it from already assigned work;
the current cursor does not prove that all preceding IDs were generalized.
Document how historical outcomes can be recovered or explicitly retain them
as legacy coverage, without double-counting them as newly screened results.
Do not retroactively claim full exact outcome accounting for historical skips
without that reconciliation. Future proof fast paths need verified outcome
metadata: the current `8000000` branch describes score one while the helper's
returned `score` is hard-coded to zero. Correct and test this before using the
helper's metadata in aggregates.

## Administrator control and observability

Extend **Administration → Campaign operations**, using the existing campaign
selector, with a **Ready candidate ranges target** integer field and Save action.
Explain the unit as full seven-plus-nine ranges, show the persisted target,
actual ready count and deficit, screening in progress, and whether inventory is
filling, full, dispatch-paused, degraded, or exhausted. The proposed initial display is
100 (Q4). Show current server-confirmed values after saving; disable concurrent
saves and report errors without overwriting them optimistically. Editing the
target is a routine campaign operation, not a campaign reset.

Recommend extending the existing `campaign.manage` authorization for writes
and the admin overview for reads. Enforce authorization and strict integer/
bounds validation server-side; client validation is additional feedback. A
version-checked update should reject a stale administrator edit and return the
current value, avoiding lost updates. Persist the target and audit event
atomically with old/new value, actor, reason, settings version, and timestamp;
extend the current audit action schema accordingly. Target changes require no
process restart and cannot change active leases or proof coverage. Read-only
administrators can see the value but cannot save it.

Expose the worker's last successful activity/heartbeat, active claims and
oldest claim age, queue depth/target, lease starvation/wait count and duration,
screening throughput/latency, generalized versus ready fallback counts and
reasons, claimed/completed candidate counts, retries/recovered claims, and
resource usage. Keep screening counts, unique coverage, and client contribution
credit separate; generalized work is server coverage, not invented volunteer
credit. Include identity/version in traces and structured diagnostics, and
show unavailable/stale metrics explicitly instead of reporting zero. An
unhealthy worker must be visible even while ready inventory still serves leases.

## Web sequence

```mermaid
sequenceDiagram
    participant Screen as Persistent screening supervisor
    participant WASM as Isolated canonical WASM evaluator
    participant DB as Campaign database
    participant Client as Volunteer browser
    participant API as Local service
    participant Admin as Administrator

    Screen->>DB: Read target, ready count and reservations on startup/wake/poll
    loop Deficit exists and bounded capacity is available
        Screen->>DB: Atomically claim full prefix range and advance generation frontier
        Screen->>WASM: Evaluate prefix plus nine zeros outside DB transaction
        alt Exact supported trace and all suffix cells untouched
            WASM-->>Screen: Generalized outcome and access mask
            Screen->>DB: Atomically finalize family coverage and exact aggregates
        else Suffix accessed or evaluation inconclusive/failed
            Screen->>DB: Atomically finalize full ready range
        end
    end
    Client->>API: Request candidate range
    API->>DB: Atomically consume ready work and persist lease/request mapping
    DB-->>API: Existing idempotent result or new full-range assignment
    API-->>Client: Lease immediately from prepared inventory, or waiting if empty
    API-->>Screen: Wake replenishment after committed inventory change
    Admin->>API: Save version-checked ready target in Campaign operations
    API->>DB: Atomically persist target and audit change
    API-->>Admin: Confirm persisted target and observed inventory
    API-->>Screen: Wake to re-read target
```

## Correctness and test plan

The local-service suite now covers the principal implementation paths below.
Long-running differential and browser end-to-end checks remain separate
follow-up validation rather than claims made by the local-service tests.

- Compare Node WASM screening outcomes and access masks with the native C++
  evaluator for fixed length-16 representatives, including halt, cycle,
  indirect load/store, self-modification, wrapped operands, and long runs.
- For prefixes whose nine suffix cells are all unaccessed, vary each suffix
  cell independently and in combinations over bounded generated fixtures;
  assert the termination and output score match the representative. Add a
  soundness test for the access-mask rule in the C++ differential suite.
- Verify a suffix read/fetch/write bit prevents whole-range skipping, even
  when most of the nine suffix cells are untouched. Verify errors, unknown
  masks, worker failures, and timeouts fall back to a full browser lease.
- Assert every dynamic skip covers exactly one aligned `16^9` family,
  never overlaps a leased or previously covered range, and updates the cursor
  once. Exercise crash recovery and duplicate screening completion.
- For skipped families, verify the representative's score is compared
  independently against each represented effective-length incumbent, the
  all-zero candidate stays at its trimmed length, and outputs of 15 characters
  or fewer are excluded as winners for lengths at least 7. Check exact counts
  for lengths 8–16 against an ungeneralized reference over smaller analogue
  domains; verify compact tied-family count/minimum/pagination and independently
  calculated suffix predicates.
- Start the service without any lease traffic. With enough dispatchable
  prefixes, observe inventory reach the configured target. Generalized ranges
  do not count toward it. Consume one range and verify a background refill;
  fill a long all-generalizable span in bounded batches and reach clean
  exhaustion without inventing browser work.
- Race two lease callers for the last ready range; only one gets it and the
  other receives waiting. Verify same-request retries, limits, validation-role
  priority, expired work recovery, and multi-range interval counts. Instrument
  the warm allocation path to assert zero evaluator calls and no virgin
  frontier advancement even if evaluation is deliberately blocked.
- Race two supervisors at a deficit of one; their transactional reservations
  prevent duplicate prefix claims and ordinary target overshoot. Exercise
  target changes during a claim, requeues exceeding target, and final endpoint
  arithmetic through `2^64`.
- Inject process failure after claim commit, after evaluation, during family/
  ready finalization, after lease commit before response, and during shutdown.
  Restart with the same database and verify no missing/overlapping primary
  ranges, no repeated aggregates, no duplicate leases, and fenced late results.
  Kill an evaluator and exhaust its wall-clock budget; full fallback inventory
  appears once while the API remains responsive. Inject DB commit failure and
  verify the durable claim remains recoverable.
- Test admin reads/writes through API and browser: persist a changed target
  across restart, refill promptly on increase, retain inventory on decrease,
  reject targets below 10 or above 10,000, reject fractional/non-integer
  values, unauthorized writes, stale versions, and failed saves; verify one
  atomic audit event for each accepted change. Pause dispatch and verify that
  new leases stop while replenishment continues toward target (Q5 B).
- Verify migration with existing leases, validation queues, legacy returned
  intervals and proof-skipped history. Check a compact multi-range proof span
  has exact coverage/counts without per-range expansion and agrees with the
  dynamic trace; test the `8000000` score metadata discrepancy explicitly.
- Add a browser journey that requests work across both a generalized and an
  ordinary prefix, sees only the ordinary complete range as a lease, submits
  it, and verifies campaign coverage includes both outcomes.
- Run a basic representative benchmark and record screen latency/rate, browser
  work avoided, warm lease latency, empty-queue wait duration, CPU use, and API
  responsiveness. Include startup and a target of 100. The goal is to confirm
  the expected fast path and catch a service regression, not to prove inventory
  can never empty or to tune the full 10–10,000 target range (Q6). If real usage
  shows repeated queue underflow or API/replay impact, use those measurements to
  decide whether to optimize or add bounded workers.

## Acceptance criteria

- A supervised background worker fills ready inventory without lease traffic,
  screens every newly reached full range (or uses an accounted checked proof
  span), and resumes safely after restart. Generalized ranges never count as
  ready browser inventory.
- Eligible requests with ready work consume a complete `16^9` range in the
  short lease transaction with no screening on the request path. Empty
  inventory yields waiting and triggers replenishment, without false exhaustion.
- The admin screen changes the durable target at runtime with authorization,
  validation, stale-edit protection, and an atomic audit record. The chosen
  default/bounds, pause policy, and initial worker policy are explicit (Q4–Q6).
- A range is skipped only when a supported checked proof or canonical exact
  trace proves all nine suffix cells irrelevant, with exact coverage/outcome
  accounting. Every inconclusive case becomes ready browser work as the
  original complete range.
- A skipped range is durably represented in coverage and exact outcome,
  score, and winner accounting; the allocator never just drops its IDs.
- Screening and lease issuance remain race-safe, idempotent across retries,
  and recoverable after process restart.
- Native C++, Node WASM, browser WASM, and server aggregation agree on the
  representative result and access mask.
- Dynamic screening is enabled after correctness checks pass and a basic
  benchmark confirms that screening is fast and the service remains responsive.
  A temporarily empty ready queue during demand spikes is acceptable and is
  measured for later tuning, not a release failure.

## Implementation verification and remaining validation

Implemented in the local service on 2026-12-13. `npm --prefix web/local test`
completed successfully: 125 tests passed, including runtime startup without
lease traffic, exact generalized-family accounting, full-range fallback,
prepared-only allocation, admin target bounds/versioning, and campaign
overview visibility. The runtime and browser UI production build also passed.

The following proposal checks are not established by that suite and remain
useful follow-up validation: differential access-mask comparison against the
native evaluator across generated fixtures, broad fault-injection at every
claim/finalize/lease commit boundary, cross-browser end-to-end coverage of an
ordinary and a generalized prefix, and a representative-load benchmark of
screening latency, queue waits, CPU use, and API responsiveness. Historical
pre-feature cursor progress remains preserved but is not retroactively counted
as exact generalized coverage, as described above.
