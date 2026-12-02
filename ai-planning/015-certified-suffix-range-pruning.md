# 015: Prune candidate ranges with certified suffix independence

## Open questions

### Q1. Should tied winners be exported as unique generalisations?

**Why it matters:** Proposal 014 requires exact tie accounting; one certified
block can contain `16^9 = 68,719,476,736` tied memories. Returning every memory
ID can overwhelm the result payload, while returning only the representative
loses the tie set. A normalized generalisation can describe a whole set of
equivalent winners compactly.

**Worked example:** A full-memory block with fixed prefix
`[1,0,0,0,0,0,0]` halts with score zero for every nine-cell suffix. If zero is
the best halted score for an effective length, every matching ID in that
length's part of the block is a winner, including variants never simulated.

**Options:**

- **A — Return unique canonical generalisations:** Store and return one record
  per distinct normalized generalisation, including its pattern/family,
  effective-length predicate, score, exact represented tie count, least ID,
  and certificate reference. Keep overlapping families disjoint in the
  exported accounting; merge different patterns only when equivalence is
  proved. Offer raw-ID expansion as an explicit paginated operation. This
  requires extending 014's winner storage/export contract.
- **B — Compact certified range families:** Store each certified range and
  its per-length tie predicates, count ties exactly, and expand IDs lazily.
  This is compact but may return repeated or overlapping descriptions of the
  same generalisation.
- **C — Explicit winners:** Materialize every tied ID before accepting the
  range. This preserves a list-only interface but can cost billions of records.

**Recommendation: A — Return unique canonical generalisations.** Canonical
records can sharply reduce payloads when many tied winners share a pattern,
while exact counts and least IDs preserve tie information. Deduplicate first
by a deterministic normalization of the generalisation syntax, proof rule,
score, and effective length. Merge semantically equivalent but syntactically
different patterns only when their denotations are formally shown equal; do
not claim complete semantic deduplication otherwise. No tied candidate is
silently lost: the record must retain its represented count and support
paginated expansion to concrete IDs.

### Q2. How should one certified memory block be aggregated across effective lengths?

**Why it matters:** The server searches complete 16-cell memories in one
global ID space, then groups results by effective program length after
stripping trailing zero nibbles. A nine-nibble suffix block can contain
memories of several effective lengths, and each length has its own incumbent.
The certificate may give every member the same score, but that score can be a
winner for some lengths and not for others.

**Worked comparative example:** Use the aligned block with fixed prefix
`[1,0,0,0,0,0,0]` and variable suffix cells 7–15. Suppose the zero-suffix
base program halts at cell 1 with score zero, and its certificate proves that
cells 7–15 do not affect execution. The block contains `16^9` memories, all
with that same execution and score. Their effective-length split is:

| Effective length | Suffix condition | Number of memories |
|---:|---|---:|
| 1 | cells 7–15 are all zero | 1 |
| 2–7 | impossible: fixed cell 0 is nonzero, cells 1–6 are zero | 0 each |
| 8 | cell 7 nonzero; cells 8–15 zero | 15 |
| 9 | cell 8 nonzero; cell 9–15 zero; cell 7 arbitrary | 240 |
| `L`, 10–16 | cell `L-1` nonzero; all later cells zero; earlier suffix cells arbitrary | `15 × 16^(L-8)` |

The counts sum to `1 + Σ(15 × 16^(L-8), L=8..16) = 16^9`.

**What option A does in practice:** The server keeps one global coverage
record and certificate for this block. It does not save a separate full
partition of every block member by length. Instead, it visits the length
predicates above and compares the certified score with each length's current
best score:

| Length | Current best | Certified score | Winner-list action |
|---:|---:|---:|---|
| 1 | 0 | 0 | Add the length-1-restricted generalisation as a tie (1 program). |
| 8 | 4 | 0 | Store no winner generalisation for this length. |
| 9 | 0 | 0 | Add the length-9-restricted generalisation as a tie (240 programs). |
| 10 | 3 | 0 | Store no winner generalisation for this length. |

For a strictly greater score, replace that length's current winner list with
the certified generalisation restricted by that length's suffix predicate.
For an equal score, add or deduplicate the restricted generalisation; for a
lower score, do not store it as a winner. If a length has no incumbent yet,
the certified score becomes its best. In every case, record the whole block
once as covered by the global certificate, independently of winner storage.

This is different from storing all `16^9` assignments or retaining a
length-by-length partition for every certified block. The winner store holds
only the current tied generalisations for each length; a stored record carries
the effective-length predicate and exact represented tie count so it can be
expanded if requested. If the score ties at length 9, for example, the server
stores one length-9 generalisation representing 240 programs, not 240 IDs.

**Options:**

- **A — Update per-length winner-generalisation lists:** Keep one global
  certificate/coverage record. For each effective length present in the
  block, compare the score with that length's incumbent and replace, append,
  or ignore the length-restricted generalisation. Do not retain losing
  generalisations or a full per-length partition of each block.
- **B — Keep a global family plus per-length summaries:** Store the full
  certificate family together with exact counts and predicates for every
  effective length, even when the family is not currently a winner. This
  simplifies later re-aggregation but stores more result metadata.
- **C — Split certified coverage by effective length:** Intersect the family
  with each length's candidate set and store separate subranges or patterns.
  This makes each record simple but can fragment range coverage.

**Recommendation: A — Update per-length winner-generalisation lists.** It
matches the result contract of retaining only the latest tied winners. The
effective-length predicates are still needed to determine which per-length
leaderboards the certified family can update, but full length partitions are
not needed for non-winning blocks. Keep the global certificate separately so
coverage remains exact even when the certified score loses at every length.

### Q3. What resource limits should bound representative runs and certificates?

**Why it matters:** Loop detection, witness construction, and native
certificate verification can consume substantial time or memory. A limit must make pruning overhead
bounded while allowing long-running but useful representatives to be
certified.

**Worked example:** A representative enters a long loop before repeating. If
the coordinator has no bound, one block can delay the campaign indefinitely;
if the bound is too small, it falls back to workers even when a short increase
would have certified billions of candidates.

**Options:**

- **A — Deterministic work budgets:** Bound simulated steps, witness bytes,
  and checker work; when any budget is exceeded, fall back to workers. Choose
  numeric defaults from prototype measurements.
- **B — Wall-clock timeout only:** Stop certificate work after a time limit.
  This is easy to operate but varies with machine load and hardware.
- **C — Unbounded attempts:** Always continue until a result or proof appears.
  This avoids false fallbacks but can stall coordinator capacity.

**Recommendation: A — Deterministic work budgets.** They make behavior
reproducible and cap cost across machines; measurements are still needed to
choose useful limits, and wall-clock watchdogs can protect the service.

### Q4. What benchmark result is required before enabling pruning by default?

**Why it matters:** A large number of skipped candidates does not guarantee a
wall-time improvement if those candidates are cheap or proof generation is
expensive.

**Worked example:** A fixed search prunes 5% of candidate IDs but spends more
time building certificates than the saved evaluations. Without a rollout
rule, it is unclear whether the feature should be enabled for all campaigns.

**Options:**

- **A — Enable after correctness equivalence:** If Lean proves soundness and
  search results match, enable it regardless of measured speed; retain the
  benchmark for observability.
- **B — Require measured net improvement:** Enable by default only on
  workloads where repeated before/after runs show wall-time improvement above
  measurement noise; otherwise keep pruning available as an opt-in.

**Recommendation: B — Require measured net improvement.** It matches the
performance goal and avoids slowing workloads dominated by cheap candidates;
the benchmark must compare identical ranges and report variance.

### Q5. How should suffix variants be counted across effective program lengths?

**Why it matters:** A zero-filled suffix gives a canonical, shorter program,
while nonzero values in otherwise unused suffix cells make longer concrete
programs with identical execution. Treating those variants as absent at their
own lengths changes 014's per-length search result contract.

**Worked example:** Let `B` be a fixed seven-cell prefix and define the
**zero-suffix base program** `P₀ = B ++ [0,0,0,0,0,0,0,0,0]`. Its effective
length is at most 7 (and may be shorter if `B` ends in zeroes). If a
certificate proves that cells 7–15 do not affect execution, every completion
`Pₓ = B ++ x`, for `x ∈ {0,…,15}⁹`, has the same trace and score as `P₀`.
However, a completion with a nonzero suffix cell has a greater effective
length. If its score equals that length's maximum, it is a concrete tied
winner at that length even though it adds no new behavior. To exhibit one
equivalent program at each length 8–16, form `Pₙ` by setting cell `n-1` to a
chosen nonzero instruction and leaving every later cell zero. Each `Pₙ` has
effective length `n` and, if the theorem applies, the same score as `P₀`.

**Options:**

- **A — Preserve concrete per-length winners:** Count each completion at its
  effective length, and compare the certified score with that length's
  incumbent. The family can be stored compactly and expanded lazily. This
  matches 014 and preserves exact exhaustive-search results.
- **B — Attribute only to the base program:** Report the behavior once at the
  base program's length and exclude longer equivalent completions from
  winner lists. This gives a canonical behavior-class result, but changes the
  meaning of per-length winners and must be an explicit search mode.

**Recommendation: A — Preserve concrete per-length winners.** The proof
establishes equal execution and score, not that other programs at each longer
length score less. Therefore “no winners at other lengths” is only valid under
option B or after comparing against each length's global incumbent. Lean must
prove the equivalence theorem; it must not prove or assume the stronger winner
claim without an explicit behavior-class result contract.

### Q6. What should the initial ready-job pool target be?

**Why it matters:** A larger pool reduces the chance that clients wait while
the server scans and certifies ranges, but it also increases queued work and
can move farther ahead of the next requested range.

**Worked example:** If four clients request work at once and the pool target
is one, three clients may wait while the producer prepares more ranges. A
target of eight gives roughly two ready jobs per client, at the cost of
preparing more work ahead of demand.

**Options:**

- **A — Fixed operator-configured target:** Set `ready_job_pool_size` in
  server configuration, with a conservative default and runtime observability.
- **B — Scale with connected clients:** Derive the target from active clients,
  such as two ready jobs per client, with configurable minimum and maximum.
- **C — No prefetch:** Prepare a range only after a client asks; this uses
  minimal queued state but can expose representative/certificate latency.

**Recommendation: B — Scale with connected clients.** It keeps a small buffer
for bursts while adapting to demand. Retain operator-configurable minimum,
maximum and multiplier; choose numeric defaults from measured refill latency
and memory use. Until those measurements exist, require an explicit configured
target rather than silently assuming a value.

**Status:** Proposed
**Created:** 2026-12-01

### Q7. When should the length-5 score floor filter longer winners?

**Why it matters:** The length-5 incumbent may improve while longer lengths are
still being searched. Publishing a longer winner against an early, lower
length-5 score can expose a result that no longer meets the requested floor.

**Worked example:** Suppose the current length-5 maximum is 12 output
characters and length 8 has a tied maximum of 12. Those length-8 winners meet
the floor and may be returned. If length 5 later improves to 13, they no
longer meet it. If the final length-5 maximum stays at 12, they remain
eligible.

**Options:**

- **A — Apply the floor to finalized exports:** Keep exact winner/generalisation
  accounting for every length internally, but publish winners for lengths
  6–16 only after the length-5 search is complete, and only if their score is
  at least the final length-5 maximum. If length 5 has no scored winner, treat
  the floor as absent. This avoids stale publications.
- **B — Stream provisional results with retractions:** Publish longer
  generalisations as soon as they meet the current length-5 incumbent; send
  explicit withdrawal/update records if that incumbent later rises above
  them. This lowers latency but requires clients to apply revisions.
- **C — Filter using the current floor with no retractions:** Publish only
  results meeting the incumbent at send time and never revise them. This is
  simple, but the final exported set may include results below the eventual
  length-5 maximum.

**Recommendation: A — Apply the floor to finalized exports.** Keep the floor
as a reporting filter only: it must not suppress execution, alter per-length
maxima, change tie counts, or affect certified coverage. This produces a stable
result set and implements the rule exactly: for each length greater than 5,
return a winner generalisation only when its score is at least the completed
length-5 winner's score. Keep all exact per-length results available for audit
and optional unfiltered export.

## Summary

Use Lean-proved soundness rules and a compiled native certificate verifier to
let the coordinator omit a complete candidate range when every candidate in
that range differs from one representative only in a suffix that the
representative's execution never accesses. The coordinator evaluates the
zero-suffix base program. A generalizer emits an execution witness and
certificate; the native verifier checks it at runtime. Lean proofs are
authored and checked during development and build validation only. The runtime
coordinator never invokes Lean, Lake, the Lean elaborator, kernel, tactics, or
proof search. If the native verifier accepts the certificate, the coordinator
records the whole range as covered without dispatching its candidates to a
worker.

The proved rule applies to both terminating runs and runs whose loop detector has
found a cycle. For a terminating run, all suffix variants must halt with the
same output. For a detected cycle, the certificate must establish that every
suffix variant follows the same preperiod and cycle behavior and is classified
as looping under the machine's defined loop semantics. A timeout or an
unverified hash match is not a cycle proof.

This proposal turns observed memory use into a conservative range-pruning
optimization. It does not assume that a suffix is irrelevant merely because a
concrete trace did not visit it: Lean must prove the soundness of the
certificate-verification rule, and the compiled runtime verifier must accept
only certificates satisfying that rule for all possible assignments to the
varying cells.

## Verified repository context

- [Proposal 014](014-distributed-search-coordinator.md) defines the intended
  candidate codec, all-length campaign, range leasing and all-ties result
  contract. The coordinator integration here depends on that proposed work.
- [Processor contract](../spec/processor.md) defines 16-cell memory, reset
  registers/PC, wrapped addresses, zero padding and full-memory cycle identity
  excluding output count. Its initial C search section is limited to lengths
  1–4 and treats cycles as unresolved. This proposal targets 014's campaign
  policy (proved cycles resolved but non-scoring); do not silently change the
  documented baseline's counters or exhaustive label.
- `haskell-impl/src/TrackedProcessor.hs:runTrackedProgramLoopCheck` detects
  exact repetition of `(PC,R0,R1,all memory)`; the current generalize command
  emits usage summaries for both HALT and repeated-state outcomes. It does not
  emit the universal certificate required here.
- [Existing Lean rules](../formalisation/GENERALISATION_SOUNDNESS.md) and
  `Formalisation/UnusedSuffix.lean` prove particular HALT patterns, including
  entry HALT and silent instruction then HALT. They do not yet establish the
  generic footprint theorem or loop generalisation proposed below.

## Goals

- Skip a range only when the compiled runtime verifier accepts a certificate
  whose soundness has been established by Lean proofs during development.
- Support both HALT and certified loop-detection outcomes.
- Make the range shape explicit: for the initial implementation, a range
  varies exactly a contiguous low-order suffix of candidate IDs while its
  prefix is fixed.
- Preserve exact range coverage and report pruned candidates separately from
  candidates actually simulated by workers.
- Measure wall-time savings and generalisation overhead against the current
  exhaustive search.

## Non-goals

- Pruning from an unproved Haskell generalisation or a single observed trace.
- Inferring that timed-out or fuel-exhausted programs loop.
- Changing program semantics, candidate scoring, or the loop detector's
  definition of a repeated state.
- Claiming a whole-range result based on a representative when any earlier
  cell also varies in that range.

## Range model

Candidate IDs encode all 16 memory cells as one base-16 integer, with cell 0
as the most significant nibble and cell 15 as the least significant. An aligned
range of `16^9` memory IDs

```text
[begin, begin + 16^9)
```

varies exactly cells 7–15 and fixes cells 0–6. This matches 014's maximum
assignment size. Require `begin mod 16^9 = 0`, a count no greater than `16^9`,
and that the exclusive endpoint stays within `16^16`. Use arbitrary precision
or checked wider-than-64-bit arithmetic for endpoints and counts: the final
endpoint is `2^64`. Follow 014's decimal-string wire encoding. Effective
program length is computed for each memory by removing trailing zero nibbles;
a single block may therefore contribute to several effective lengths (see Q2).

Ranges not meeting these conditions are split into aligned nine-cell suffix
blocks or sent to workers unchanged. A smaller final range may be pruned only
if its exact varying-cell set is covered by the certificate; zero padding is
part of the 16-cell memory image, not a separate variable region.

For each full aligned block, name its zero-suffix member the **zero-suffix
base program**: for fixed prefix `B` in cells 0–6, this is `P₀ = B ++ 0⁹`.
Its effective length is at most 7. It is the canonical representative to run
for suffix-independence pruning; for an aligned block it is also the first
candidate ID. A Lean theorem should establish that if the certified execution
does not access cells 7–15, every completion `Pₓ = B ++ x` has the same
execution trace and outcome as `P₀`, for both HALT and certified loop results.
In particular, all have the same output score. Completions with nonzero
suffixes may nevertheless have effective lengths 8–16, so their per-length
winner status still depends on that length's incumbent (Q5). The canonical
length ladder `P₈,…,P₁₆` sets just cell `n-1` to one chosen nonzero instruction
for each `n` and leaves all later cells zero. This makes the construction
explicit and gives a small, direct Lean test family.

## Soundness rule

For a representative memory `m`, let `S` be the suffix cells that vary within
the assigned range. Every candidate memory `m'` in that range must agree with
`m` outside `S`. The generalizer returns an execution certificate with:

- the fixed memory prefix and varying suffix boundary;
- an execution witness and outcome (`halted` or `loop`);
- all instruction fetches, operand/data reads, branch decisions, and any
  memory writes made before the outcome;
- the exact output information required by the search objective;
- a checkable finite witness; a build-time Lean theorem establishes that
  acceptance by the runtime verifier implies arbitrary assignments to `S`
  preserve that outcome.

The initial rule is deliberately strict: no cell in `S` may be fetched, read,
or written during the witnessed execution. Each step therefore sees the same
opcode, operands, registers, program counter, and output event in every
completion. The build-time Lean theorem proves by induction over the execution
witness that all completions remain in lockstep outside `S`. The runtime
verifier checks the witness using the corresponding compiled rule. The
footprint covers wrapped
operand fetches, indirect LOAD reads, STORE destinations and HALT's instruction
fetch; check it from the semantics rather than trusting a supplied access
bitmap. Writes in the fixed prefix are allowed if the certificate shows the
same write occurs in every run. Relaxing the ban on writes into `S` requires a
separate proof rule.

For a halted execution, the witness ends at HALT, and the theorem establishes
the same output trace for every completion. Use exact output-trace equivalence
initially, matching existing Lean pattern semantics; a weaker score-only rule
needs a separate proved certificate format. For maximum halted
output-character count, compare
the certified score with the current incumbent atomically with accepting range
coverage: a greater score replaces incumbent winners, an equal score adds the
entire family, and a lesser score contributes no winners. If there is no halted
incumbent yet, even score zero establishes one. A certified family may therefore
be skipped regardless of its score after its result has been incorporated.
Preserve exact tie multiplicity and the lowest winning ID; see Q1 for storage.
The proof result itself is independent of subsequent incumbent changes.

For a loop result, the witness contains a finite preperiod and a nonempty
cycle. The cycle certificate must show a repeated semantic configuration,
including program counter, both registers, and all 16 memory cells, matching
the repository's cycle key. No HALT may occur before the repeated state. States
of different suffix completions need not be equal: each retains its own suffix.
Prove equality of the cycle's endpoints within each completion, using unchanged
suffix cells and lockstep equality of registers, PC and memory outside `S`. If
the production loop detector uses a hash, the matching states must be
equality-checked; a hash collision alone is not evidence. The build-time Lean
theorem proves that every suffix completion follows the same preperiod and
repeats the cycle. If output occurs in the cycle, the certificate records the
cycle's output events as well. Under the current search rule that only halted
programs contribute a score, a proved loop is a non-scoring result and can be
skipped for maximum-score search. If a future objective scores nonterminating
output, its cycle-output semantics must be specified and compared explicitly.

Fuel exhaustion, client cancellation, crashes, and a loop detector's
unverified timeout remain `unknown`; they do not authorize pruning.

## Coordinator workflow

1. Allocate an ordinary candidate range and verify its length, alignment,
   prefix, suffix width, and endpoint.
2. Construct and evaluate the zero-suffix base program for the block with the
   canonical evaluator and obtain a halting or loop witness. If it is
   unresolved, dispatch the range normally.
3. Ask the generalizer to emit a suffix-independence certificate for the
   range's varying cells.
4. Check the certificate with the compiled native verifier against the pinned
   machine-semantics and certificate-format revisions. Reject unsupported or
   malformed certificates and dispatch the range normally. Do not start Lean,
   Lake, or a proof-checker process in this request path.
5. For a verified certificate, atomically incorporate the whole family into
   score/tie accounting and record the range as `pruned_certified`, its
   representative, proof identifier, proven outcome and score, and exact
   candidate count. Advance coverage exactly as if a completed job covered
   the range.
6. Otherwise, lease the range to a worker and retain normal retry behavior.

## Ready-job pool

The server must keep a configurable pool of dispatchable candidate jobs ready
for clients. A job is one candidate range using 014's range size, not one
individual memory ID. Configure `ready_job_pool_size = N` as the target number
of unleased, worker-required jobs available for dispatch. The default `N` is a
deployment setting to tune from representative-run throughput, client request
latency, memory use and active client count; it must not be hard-coded as a
semantic constant.

Maintain a background range producer with a durable scan cursor. While the
ready pool contains fewer than `N` jobs and unclassified search space remains,
the producer repeatedly takes the next range in candidate-ID order, evaluates
its zero-suffix base program, and applies the certificate rule above. If the
range is certified redundant, atomically record its coverage and winner
accounting, advance the cursor, and continue scanning. If certification fails
or exceeds its budget, put that range into the ready pool and continue scanning
until the pool reaches `N` or the search space is exhausted. Thus the server
fills the pool with the next `N` ranges that actually need client evaluation,
skipping ranges already covered by valid certificates.

When a client requests work, atomically lease the earliest ready job and
schedule replenishment immediately. Expired jobs are requeued ahead of newly
scanned ranges, preserving the server's retry priority; they count as ready
jobs. If fewer than `N` ranges remain after certified pruning, expose the
remaining count and mark the search exhausted rather than waiting forever.
Pool contents and the scan cursor must survive restart, and range allocation,
certificate coverage and queue insertion must be transactional so a crash
cannot create a gap or duplicate job. Bound producer concurrency and its
representative/verifier budgets so pool filling cannot starve result handling.

The pool size controls how far ahead the server prepares dispatchable work; it
does not change range boundaries, pruning soundness, coverage, or winner
semantics. Report the configured target, current ready count, scan cursor,
certified ranges skipped during refill, and time spent waiting for refill.

Representative execution, witness construction and checking need explicit
resource limits; exceeding any limit falls back to workers without accepting
coverage. These limits affect pruning rate, never soundness; see Q3 for the
budget policy. Bind the checked claim to campaign length, block
prefix/bounds, canonical reset state, codec, semantics and certificate
versions; a proof for another block cannot be reused merely because it has a
matching digest. Certificate acceptance and lease allocation must share the
same transaction/ownership rule, preventing a worker lease from being issued
while that block is certified. Stale submissions after certification must
not add coverage or ties again.

Runtime certificate verification must be deterministic and local to the
coordinator, using a standalone compiled verifier. The verifier's soundness
against the formal machine semantics is proved in Lean during development and
build validation; CI must reject a verifier build whose source/model revision
does not match the checked proof. A client or generalizer may propose a
certificate, but its claim alone does not change coverage. No Lean executable,
Lake command, elaborator, kernel, tactic engine, or proof search runs while
serving a campaign.

## Loop detection and formalisation

The loop proof must use the same semantic state projection as the production
detector. If the detector omits output count or output history when deciding
that machine state repeated, Lean must still account for output events
separately. The theorem should distinguish:

- the repeated control state proving future machine behavior cycles;
- output events emitted during the prefix and each cycle;
- the search's scoring policy for halted versus looping programs.

The first Lean deliverable is a generic suffix-independence theorem for a
finite execution witness. It should prove that two memories equal outside `S`
produce corresponding steps with equal PC/registers, equal memory outside `S`,
and identical events when the witness accesses no cell in `S`. The next
deliverables specialize the theorem to a HALT witness and to a lasso-shaped
loop witness, and prove that acceptance by the runtime verifier implies the
required witness conditions. Implement the runtime verifier as a standalone
native component (or generated native artifact) with a pinned version and
certificate format. Run Lean proof checking in development and CI only;
runtime verification must not launch Lean or Lake. Concrete certificates for
existing programs are generated by the evaluator/generalizer and checked by
the native verifier; Lean may additionally check fixtures in CI.

## Accounting and observability

Every candidate remains covered by exactly one accepted range outcome:
`evaluated_by_worker` or `pruned_certified`. These are coverage provenance,
not terminal classifications: worker unknowns remain unresolved as in 014.
The representative is physically executed but belongs to its certified block's
coverage once only; simulation telemetry may overlap provenance categories and
must say so. The coordinator stores range
boundaries, candidate count, outcome class, score where applicable,
representative ID, evaluator revision, certificate format revision, and
certificate digest. Winner export groups tied IDs by deterministic canonical
generalisation, effective length and score; each record carries exact tie
count and least ID, while concrete IDs are available only through paginated
expansion. The finalized export applies Q7's length-5 score floor to lengths
6–16. Internal per-length maxima and ties remain exact and unfiltered.
Retries may not overlap a certified range. Progress UI reports both total
coverage and the split between simulated and proof-pruned candidates, so
pruning cannot make incomplete work appear complete.

Report at least:

- representative executions and certificate-checking time;
- candidates and ranges pruned by HALT certificates;
- candidates and ranges pruned by loop certificates;
- worker candidates and total worker time;
- end-to-end wall time, compared with the same unpruned range set;
- rejected certificates and fallback-to-worker counts.
- raw tied-ID count, unique canonical-generalisation count, serialized winner
  payload bytes, and the reduction versus listing every tied ID;
- winners withheld by the length-5 floor, with the floor score and finalized
  length-5 result that caused the filter.

## Performance expectations

The speedup is determined by avoided execution work, not just candidate
count. A suffix certificate can cover up to `16^k` assignments while requiring
one representative run and one native certificate check, but simple programs that halt
quickly may represent little total runtime. Conversely, a broad suffix family
whose members would otherwise run for many steps can save substantial time.
Generalisation and native-verifier costs must be measured on the target
backend; Lean proof development/checking time is a build-time cost and must
not be included as runtime pruning overhead.

Use a fixed candidate range set for before/after comparisons. Verify identical
search results and complete coverage, then compare wall time, representative
overhead, worker execution time, and the fraction of total baseline work
eliminated. Do not infer a speedup from the number of skipped candidates
alone.

Default enablement depends on the measured net effect; see Q4.

## Implementation sequence

1. Define the range-to-memory mapping and aligned suffix block validation in
   the shared candidate codec.
2. Add Lean's generic finite-witness suffix-independence theorem and prove
   halted-run equivalence. Prove separately that effective-length calculation
   maps `P₀` to a length no greater than 7 and each ladder member `Pₙ` to
   exactly `n`; connect this to the theorem showing identical execution and
   output score. Do not infer per-length winner status from score equivalence.
3. Formalize the production loop detector's equality key and prove
   suffix-independence for a preperiod-plus-cycle witness, including output
   events and the current non-scoring rule for loops.
4. Extend the generalizer to emit a checkable access witness. Keep unsupported
   traces ineligible for pruning.
5. Add coordinator certificate checking, `pruned_certified` coverage records,
   and exact accounting.
6. Add tests for read/fetch from the suffix, writes into the suffix, indirect
   reads, control flow into the suffix, HALT certificates, loop certificates,
   hash collisions, timeouts, misaligned ranges, and endpoints. Include
   a nine-cell varying suffix, endpoint `2^64`, effective lengths derived from
   trailing zeros, and wraparound operand reads at PC 15. Use small suffix
   widths in exhaustive differential fixtures while retaining nine cells for
   production pruning. For a certified prefix, check that `P₀` and each
   canonical ladder member `P₈` through `P₁₆` have the stated effective lengths
   and identical outcomes, traces and scores. Positive fixtures include
   full-memory prefixes
   `[1,0,0,0,0,0,0]` (HALT) and `[13,0,0,0,0,0,0]` (silent self-loop);
   `[8,15,13,0,0,0,0]` covers an output-producing cycle with nine untouched
   variable cells. Check lower/equal/higher certified scores, no incumbent,
   exact tie counts by effective length, least-ID winner, canonical
   generalisation deduplication, overlapping-family accounting, paginated ID
   expansion, the length-5 floor at equality and below, no length-5 scored
   winner, and atomic finalized export. Check that a later length-5 incumbent
   increase changes only the final filter, not internal winner accounting.
7. Run a before/after comparison on identical ranges and publish the measured
   outcomes and coverage accounting.

## Acceptance criteria

- Build-time Lean proofs establish halted and loop-result suffix independence
  for every certificate accepted by the runtime verifier, including output
  behavior relevant to scoring.
- Build-time Lean proves the zero-suffix base program has effective length at most 7 and
  the canonical ladder members have lengths 8–16 while preserving the
  certified execution result and score.
- Only aligned ranges whose variable cells are fully covered by the
  certificate can be marked pruned.
- A change to any accessed suffix cell, an unresolved run, an invalid loop
  witness, or an unsupported program falls back to ordinary worker evaluation.
- Pruned and evaluated ranges together form exact, gap-free, non-overlapping
  coverage, including after retries and server restarts.
- The server maintains a durable, configurable ready-job pool and scans past
  certified ranges until it has prepared the next `N` ranges requiring client
  evaluation, or reaches search exhaustion; expired jobs retain dispatch
  priority.
- Runtime pruning invokes only the compiled native verifier; no Lean, Lake,
  elaboration, kernel, tactic, or proof-search process runs in the campaign
  request path.
- The pruned search returns the same winners, scores, and tie set as the
  unpruned reference search on validation ranges.
- Winner export returns one record per unique canonical generalisation with
  exact represented tie counts and least IDs, and supports paginated concrete
  ID expansion without losing or double-counting tied candidates.
- Final export for lengths greater than 5 includes only winners whose score is
  at least the finalized length-5 winner score; this filter does not alter
  internal search results or certified coverage.
- Performance results report wall time and avoided execution work, not only
  candidate counts; winner payload size and generalisation deduplication are
  measured as well.
