# 037: Generalize candidate ranges before browser allocation

**Status:** Proposed  
**Created:** 2026-12-11
**Updated:** 2026-12-13

## Goal

Before the server gives a browser a complete length-16 candidate range, run the
canonical evaluator once on that range's representative: its fixed seven
nibbles followed by nine zero nibbles. Use the evaluator's access generalizer
to determine whether changes anywhere in the nine-nibble suffix can affect
execution. If the complete suffix is proven irrelevant, account for the range
on the server and do not send billions of equivalent candidates to a browser.
If the proof does not cover the entire suffix, keep the current behavior and
lease the complete range to a client.

The goal is safe exhaustive-search coverage and reduced volunteer work. A
generalized range must be recorded and included in result accounting; it must
not be silently discarded just because its representative is not currently a
winner.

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

The web app already builds the same C++ machine as Node-compatible WASM. The
export `i4917_evaluate_candidate_with_accesses` returns termination, steps,
output score, and the 16-cell access mask. The browser's **Generalize** page
uses this export today. The local allocator currently uses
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
coverage and aggregate outcome before advancing the cursor.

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
   outcome is supported, and `suffix_mask == 0`. That establishes that all
   nine leased cells are untouched by the representative's complete
   execution. Every suffix assignment then has the same execution and score.
3. Record the generalized family as covered, with the representative ID,
   half-open range bounds, termination, score, steps, access mask, evaluator
   build ID, semantics revision, and generalizer version. Include its exact
   represented candidate count in campaign totals and feed the representative
   outcome into winner aggregation.
4. If any suffix bit is accessed, evaluation errors, the mask is invalid, or
   the evaluator cannot finish within its screening budget, do not generalize
   the range. Make the entire original aligned range available to a browser.
   Never split a lease or silently issue a shorter range in this change.
5. Apply server-side screening to every newly reached aligned range, including
   ranges after a restart. Existing checked proof rules can remain as an
   optional fast path, but both paths must produce the same durable coverage
   record and exact accounting.

Access-mask absence proves execution equivalence, not winner status by itself.
The server must still compare the representative score with the best score
for every effective program length represented by the family. Preserve exact
per-length counts, tied winner families, and the least candidate ID required
by the product result contract. If current result storage cannot express this
family without expanding every candidate ID, extend that storage before
marking the range complete.

For a range in which the seven-nibble prefix is `8000000`, for example, the
representative is `8000000000000000`. If its exact trace confirms that cells
7–15 are never read or executed, the server can cover the whole `16^9` family
as the same one-character result. It must still record that represented
result and compare it against the current incumbent; it is not enough to move
the allocator cursor past the range.

## Allocation and recovery

Do not hold a SQLite write transaction open while running a potentially long
program. Claim the next aligned prefix durably, run the representative in an
isolated bounded worker, then atomically commit one of two outcomes:

- **Generalized:** persist the family coverage and exact aggregates, then
  advance the campaign cursor past the full prefix range.
- **Needs browser work:** create a ready interval for the full `16^9` range,
  then advance the cursor. Lease creation consumes the ready interval using
  the existing account limits, validation, idempotency, and full-range checks.

Persist an in-progress screening record so a process crash cannot lose a
claimed prefix. On restart, resume or safely retry that same representative;
commit operations must be idempotent. Limit screening concurrency and the
number of prefetched prefixes. If a screening worker crashes or exceeds its
time budget, convert the claimed prefix to a ready browser interval rather
than blocking campaign progress. The old proof-backed rules remain a safe
fallback while dynamic screening is unavailable.

## Web sequence

```mermaid
sequenceDiagram
    participant Client as Volunteer browser
    participant API as Local service
    participant DB as Campaign database
    participant Screen as Generalization worker
    participant WASM as Canonical C++ WASM evaluator

    Client->>API: Request a candidate range
    API->>DB: Claim next aligned seven-nibble prefix
    DB-->>API: Durable screening claim
    API->>Screen: Evaluate prefix plus nine zero nibbles
    Screen->>WASM: Candidate ID, length 16, access-trace output buffer
    WASM-->>Screen: Outcome, score, steps, access mask
    alt Exact result and suffix access mask is zero
        Screen-->>API: Entire suffix family is execution-equivalent
        API->>DB: Record family coverage and per-length aggregates
        API->>DB: Advance cursor beyond the full 16^9 range
        API->>DB: Claim next prefix and continue screening
    else Suffix is accessed or screening is inconclusive
        Screen-->>API: Do not generalize this prefix
        API->>DB: Queue the complete aligned range for browser work
        API-->>Client: Lease the complete seven-plus-nine range
    end
```

## Correctness and test plan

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
- Assert every successful skip covers exactly one aligned `16^9` family,
  never overlaps a leased or previously covered range, and updates the cursor
  once. Exercise crash recovery and duplicate screening completion.
- For skipped families, verify exact totals and per-effective-length winner
  counts match an ungeneralized reference over smaller analogue domains and
  independently calculated suffix predicates. Confirm the least winner ID is
  unchanged.
- Add a browser journey that requests work across both a generalized and an
  ordinary prefix, sees only the ordinary complete range as a lease, submits
  it, and verifies campaign coverage includes both outcomes.
- Benchmark screen cost, timeouts, ranges screened per second, browser work
  avoided, and end-to-end campaign throughput. Do not enable the dynamic path
  by default until correctness equivalence passes and measured net throughput
  improves over the current proof-only allocator.

## Acceptance criteria

- The server screens the zero-suffix representative before handing out every
  newly reached length-16 candidate range.
- A range is skipped only when the canonical exact trace proves all nine
  suffix cells untouched; every inconclusive case goes to a browser as the
  original complete range.
- A skipped range is durably represented in coverage and exact outcome,
  score, and winner accounting; the allocator never just drops its IDs.
- Screening and lease issuance remain race-safe, idempotent across retries,
  and recoverable after process restart.
- Native C++, Node WASM, browser WASM, and server aggregation agree on the
  representative result and access mask.
- Dynamic screening is enabled by default only after correctness checks pass
  and the benchmark shows a repeatable end-to-end improvement.

## Open questions

### Q1. Should the first implementation generalize only fully untouched nine-cell suffixes?

**Why it matters:** The C region generalizer can describe internal free cells,
but the web API currently requires complete contiguous nine-nibble leases.
Skipping a partial family would require partitioning one candidate range into
multiple smaller assignments or representing non-contiguous coverage.

**Worked example:** The representative accesses cell 9 but not cells 7–8 or
10–15. The family where cell 9 remains zero may generalize across many IDs,
but the entire aligned prefix range is not one execution-equivalent block.

- **A — Require all nine suffix cells to be untouched.** Skip the complete
  aligned range only when bits 7–15 are all clear; otherwise lease the entire
  range. This is simple, exact, and preserves the current range contract.
- **B — Partition around accessed suffix cells.** Recursively generate
  disjoint fixed/wildcard subfamilies, then define a new API and accounting
  contract for non-contiguous or smaller browser work.

**Recommendation: A.** It delivers the requested screening behavior with a
single sound condition and no lease protocol change. Consider B only after
measuring how much additional work internal wildcard families would remove.

### Q2. How should a screened family affect exhaustive-search results?

**Why it matters:** A family may be equivalent to its representative without
being a winner, and a represented family may contain concrete programs at
several effective lengths.

- **A — Persist a compact family result and aggregate exact per-length
  counts.** Keep coverage separate from winner records; retain the family
  predicate, score, exact counts, and minimum IDs needed to reproduce current
  leaderboard semantics.
- **B — Skip only families already proven unable to affect any published
  result.** This needs no generalized result store, but delays useful skips
  until incumbents are established and complicates replay after an incumbent
  changes.

**Recommendation: A.** It makes the server's coverage complete and independent
of allocation order. Do not mark a family covered until its outcome has been
aggregated under the existing result contract.

### Q3. Which evaluator should run the access trace on the local server?

**Why it matters:** The server must use exactly the same machine semantics as
browser workers and replay validation or a skipped family could be classified
differently from client work.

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

**Implementation status:** Not started.
