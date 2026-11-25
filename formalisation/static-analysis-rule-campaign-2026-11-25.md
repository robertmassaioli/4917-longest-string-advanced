# Static pre-run rule hill climb

## Campaign definition

- **Base:** `main` at `51932b1ce0df09ee7ff1cc2353d9e46f2938c133`.
- **Campaign branch/worktree:** `codex/static-pre-run-rules` at
  `/Users/robertmassaioli/Code/4917-longest-string-advanced.worktrees/static-pre-run-rules`.
- **Target:** find static rules that safely avoid machine simulation while
  retaining the exact longest-output result and a useful account of skipped
  candidates.
- **Evaluator:** prove rule theorems with Lean (`lake build`); count the exact
  candidate fraction covered at lengths 7, 9, and 16; then compare three
  alternating full-search runs for CPU length 7 and Metal length 9, using
  median wall time and the same default provisional-winner capture behavior.
- **Baseline:** the immediately preceding search change measured CPU length 7
  at 5.438893 s median (runs 5.816040, 5.438893, 5.424215) and Metal length 9
  at 74.689790 s median (75.247484, 74.689790, 76.153155). The changed search
  already skips first-cell-zero programs. See
  `../c-impl/benchmarks/skip-leading-zero-2026-11-25.md`.
- **Correctness guardrails:** no `sorry`/`admit`; every accepted skip must be
  justified by a Lean theorem or a Lean-checked score upper bound; original
  winner score and tied-winner capture must be preserved; reports must
  distinguish executed, statically classified, and skipped candidates.
- **Acceptance target:** at least 5% fewer actual simulator executions on a
  tested search and at least 2% median wall-time improvement on one backend,
  with no more than 1% regression on the other. Prefer range/subtree skipping
  over an O(program-length) predicate in every candidate iteration.
- **Budget:** up to 3 rounds with up to 3 competing candidates each; stop
  after two consecutive rounds without an accepted measured improvement.
  Shared GPU benchmarks will run serially to avoid contention.
- **Landing:** campaign branch only. Do not merge to `main` or push without a
  separate request.

## Initial rule board

Frequencies below are from uniform length-`N` nibble vectors, before overlap
with the existing first-cell-zero skip. Score bound `B` only permits pruning
against a strictly larger incumbent unless ties are counted analytically.

| ID | Static predicate | Lean result sought | Estimated coverage / check cost | Initial verdict |
|---|---|---|---|---|
| R1 | A sequential prefix of 1–7 opcodes followed by opcode 0 | Halts with score 0; prefix does not change memory or control flow | 4.861% at N=16; ≤16 nibble reads; successful prefixes form skippable suffix subtrees | Top candidate |
| R2 | `m0 ∈ {8,9,10,11,12,15}` and `m2 = 0` | Halts within two instructions; score 0 except OUTPUT, whose score is ≤2 | 2.344% for N≥3; two indexed reads; prefix subtrees | Test with exact tie accounting |
| R3 | `m0 ∈ {13,14}` and `m1 = 0` | Silent fixed-state loop | 0.781% for N≥2; two reads; two prefix subtrees | Top candidate |
| R4 | `m0 ∈ {11,12}` and `m1 = 2` | STORE writes reset zero into cell 2, then HALT; score 0 | 0.781% for N≥2; two reads; prefix subtrees | Top candidate |
| R5 | Cells before an opcode 13 are only 1–7; jump operand targets an earlier address | Silent infinite loop | 0.540% at N=16; up to 16 nibble reads; contiguous suffix subtrees | Proved narrow variant; low priority |
| R6 | `m0 ∈ {13,14}`; target `m1 ≥ 2` selects a zero cell; opcode 14 requires `r0=0` | Jump reaches HALT in two instructions | 7.275% at N=7, 5.811% at N=9, 0.684% at N=16; prefix + indexed read | Candidate |
| R7 | No initial opcode 8, 11, or 12 anywhere | Cannot produce output (memory is immutable); halt/cycle need not be classified | `(13/16)^N`, 15.3% at N=9 and 3.61% at N=16; scan/bit mask; sparse class | Candidate; score-only pruning |
| R8 | At N=16, no opcode 0, 11, or 12 | Cannot halt; finite-state machine eventually repeats | 3.61% at N=16; 16-cell scan; avoids all execution/cycle detection | Proved; benchmark potential |
| R9 | A restricted zero-register PC trace using opcodes 1, 2, 7, 13, 14, 15 reaches zero or repeats | HALT with score 0 or a silent cycle | At least 2.34% for N≥3; up to 16 reads/visited bits | Higher-cost abstract interpreter |
| R10 | Immutable-memory reachable CFG contains no reachable STORE and has an
  acyclic control-flow graph; compute a weighted output path bound | All branches halt and output is below a path bound | At least 3.91% for N≥3; up to 16 nodes and 32 edges | Highest implementation cost; score-dependent |

The proof rounds established R1–R8, with R5 narrowed to a silent-loop prefix
that has a straightforward invariant. R7 was integrated into the CPU and
Metal searchers and measured on full searches. The broader R5 statement is
not proved: Lean counterexamples show why conditional jumps, stores, output,
and operand-cell targets need separate analysis. R9 and R10 have sound
certificate theorems in the existing `PreRunChecksB` module, but no automatic
static analyzer that recognizes useful candidate classes yet.

## Results

### First-round proof results

| Rule | Lean conclusion | Exact coverage at N=7 / 9 / 16 | Static cost / search value | Decision |
|---|---|---:|---|---|
| R1 | Proved: sequential opcodes 1–7 followed by 0 halt silently | 4.827% / 4.855% / 4.861% | Up to 16 reads; matching suffixes form contiguous prefix-tree subtrees | Per-candidate check rejected by benchmark; keep theorem for a future range enumerator |
| R2 | Proved: second instruction halts; score ≤2 | 2.344% / 2.344% / 2.344% | At most three nibble reads; only prune once incumbent score exceeds 2 | Keep as a conditional score bound |
| R3 | Proved: opcodes 13/14 with operand 0 are a silent fixed loop | 0.781% / 0.781% / 0.781% | Two reads; can classify without cycle detection | Keep as a proved lemma |
| R4 | Proved: opcode 11/12 with operand 2 stores zero into cell 2, then halts | 0.781% / 0.781% / 0.781% | Two reads; saves a two-instruction simulation | Keep as a proved lemma |
| R7 | Proved: if the initial memory contains no 8, 11, or 12, output is always empty | 23.376% / 15.432% / 3.607% | Constant-time bit-plane check; score-zero class | **Accept and implement** |
| R5 | Proved narrow variant: a 1–7 prefix reaches opcode 13, which jumps to an earlier address; run is a silent loop | 0.551% / 0.540% / 0.540% | Up to 16 reads; matches are prefix subtrees | Proof-only; low coverage |
| R6 | Proved: initial opcode 13/14 jumps to a zero target ≥2; opcode 14 additionally requires reset R0=0 | 7.275% / 5.811% / 0.684% | Padding makes this common at short lengths; halts silently after two steps | Proof-only pending benchmark |
| R8 | Proved: at N=16, no 0/11/12 keeps memory fixed and prevents halt; state repeats within 4096 steps | 0% / 0% / 3.607% | Full-memory scan may replace long cycle detection | Proof-only pending length-16 benchmark |
| R9 | Standalone trace recognizer not proved; `PreRunChecksB.immutableKeyCertificate_bound` proves supplied closed invariant and finite output-key set bound score by `2*K` | Unknown until recognizer implemented | Sound proof certificate, but no measured static coverage | Keep certificate route; do not prune without a checked certificate |
| R10 | Automatic CFG extractor not proved; `graphCertificate_bound`, `componentCertificate_bound`, and `staticPCBudget_bound` prove supplied score budgets | Unknown until certifier implemented | Sound certificate frameworks, but no measured search reduction | Defer automatic extraction |

The R2–R4 union is `79/2048` (3.8574%) for lengths at least 3, after
subtracting the one overlap between R2 and R4. R1, R2–R4, and R7 overlap, so
their coverages must not be added directly. The accepted implementation
currently uses R7 alone.

### End-to-end measurements for R7

| Search | Existing baseline median | R7 median | Runtime improvement | Simulator calls removed |
|---|---:|---:|---:|---:|
| CPU length 7 | 5.340056 s | 3.959181 s | 25.86% (1.349×) | 57,921,708 of 251,658,240 (23.02%) |
| Metal length 9 | 72.135533 s | 59.178539 s | 17.96% (1.219×) | 9,788,768,652 of 64,424,509,440 (15.19%) |

The length-7 search retained score 172, 26 tied winners, and first winner
`[1,8,10,14,4,1,15]`. Length 9 retained the unique score-678 winner
`[8,8,13,1,14,5,2,6,15]`; winner capture produced the expected provisional
records, saved in
[`c-impl/metal-search-length-9-provisional-winners.jsonl`](../c-impl/metal-search-length-9-provisional-winners.jsonl).
The final line is the score-678 winner; the preceding rows are provisional
records that were later surpassed. The CPU and GPU implementations report
statically pruned candidates separately from simulations. The rule is accepted
against the campaign target on both backends. The outer ID loop still visits
each candidate; eliminating these IDs from iteration entirely is a follow-up
optimization.

Verification on the R7 candidate branch: full `lake build`, full C++/Metal
release build, and all six CTest tests passed. A one-cell CPU/Metal search also
agreed on the score-1 winner `[8]`, with 12 statically pruned IDs. The Lean
module includes both the no-output theorem and a proof that `[8]` is a
positive-score witness, justifying omission of score-zero programs from the
winner set.

### R1 prefix-subtree trial

A first implementation checked R1 at each current ID and jumped across the
matching suffix block. CPU and Metal search results remained identical, and
the extra class removed 7,463,421 additional simulated candidates at N=7 and
2,391,086,145 at N=9. It did not meet the performance bar:

| Search | R7-only median | R7 + R1 trial median | Change | Decision |
|---|---:|---:|---:|---|
| CPU length 7 | 3.959181 s | 3.996770 s | 0.95% slower | Reject per-candidate implementation |
| Metal length 9 | 59.178539 s | 59.305778 s | 0.22% slower | Reject per-candidate implementation |

R1 candidates often execute only a short silent prefix and HALT, so the
recognizer's per-ID branching costs more than the run it avoids. The theorem
still supports skipping matching ranges when an enumerator can jump directly
between prefix subtrees without checking each intervening ID. That iterator
design remains a separate, untested candidate.

### Updated CPU-versus-Metal runtime estimates

The table below applies the accepted R7 rule. The CPU length-9 reference is
7,558.18 seconds from the recorded exhaustive run; its R7-adjusted length-9
time is projected because the CPU rule was benchmarked at length 7, not 9.
The CPU projection uses 18.44× growth per nibble. Metal length 9 is measured
at 59.178539 seconds after R7, and later lengths use 16× growth per nibble.
For both backends, the estimated R7 saving at each length follows the fraction
of candidates it excludes after the existing first-cell-zero skip,
`(12/15) × (13/16)^(N−1)`. The measured CPU length-7 and Metal length-9
speedups calibrate the per-candidate overhead in that model. Only the Metal
length-9 time is directly measured with R7 in this table.

| Length | Candidate vectors | CPU with R7 | Metal with R7 | Projected CPU/Metal ratio |
|---:|---:|---:|---:|---:|
| 9 | 68.7 billion | 1.71 h projected | 59.18 s measured | 104× |
| 10 | 1.10 trillion | 1.36 days | 16.31 min | 120× |
| 11 | 17.6 trillion | 25.8 days | 4.46 h | 139× |
| 12 | 281 trillion | 1.33 years | 3.04 days | 160× |
| 13 | 4.50 quadrillion | 24.9 years | 49.4 days | 184× |
| 14 | 72.1 quadrillion | 465 years | 2.19 years | 212× |
| 15 | 1.15 quintillion | 8,670 years | 35.5 years | 244× |
| 16 | 18.45 quintillion | 161,000 years | 573 years | 282× |

These are single-machine estimates, not length-9-and-up full-run measurements.
They assume the historical CPU and Metal scaling factors continue to hold;
longer workloads may differ as cycle lengths and output behavior change.

### Remaining candidates and priority

| Rule | Status | Next evaluation |
|---|---|---|
| R5 | Proved narrow variant: a prefix of opcodes 1–7 reaches opcode 13, which jumps to an earlier address | Exact coverage is 0.551% at N=7, 0.540% at N=9, 0.540% at N=16. The check can be folded into prefix-subtree enumeration; it classifies silent loops but covers a small fraction. Broader cases with conditionals, stores, OUTPUT, or arbitrary earlier byte addresses have checked counterexamples. |
| R6 | Proved, not benchmarked: initial opcode 13/14 targets a zero cell ≥2; opcode 14 needs reset R0=0 | Exact coverage is 7.275% at N=7, 5.811% at N=9, 0.684% at N=16. Compare its indexed check with the two-step simulation it replaces. |
| R8 | Proved, not benchmarked: at N=16 no HALT or STORE exists in full memory | Exact coverage is 3.607%. Benchmark whether a 16-cell scan pays off by replacing simulation and cycle detection. |
| R9 | No standalone recognizer proved; closest score-certificate theorem exists in `PreRunChecksB` | Use only if an abstract trace emits a closed invariant and finite key certificate, then measure its acceptance rate and scan cost |
| R10 | No automatic CFG extractor proved; graph and component budget certificates are proved in `PreRunChecksB` | Defer until a small certifier can produce the certificates cheaply and soundly |

### Bang-for-buck score

The working score is **measured time saved per candidate-search cost**, with
proof status as a hard gate:

1. **R7 — highest confirmed value.** Its Lean theorem is general over all
   machine states and all finite fuel, the implementation check is a fixed
   bit-plane operation, and the measured full-search wins exceed the 2%
   threshold on CPU and Metal.
2. **R1 — promising only with a better iterator.** Its 4.8% class is score
   zero and each match describes a contiguous suffix subtree. A per-candidate
   recognizer regressed both measured backends slightly, so only a true
   prefix-tree enumerator is worth another attempt.
3. **R8 — plausible length-16 value.** The no-halt theorem and 4096-state
   repetition bound are proved. Its 3.61% coverage could skip long runs, but
   a full-memory scan may outweigh short-cycle savings; measure length 16.
4. **R2–R4 — cheap recognition, smaller likely return.** R2 has a useful
   score bound only after the incumbent exceeds 2. R3 and R4 terminate or
   cycle in at most two steps, so the machine work saved is small.
5. **R6 — cheap check with modest expected return.** The proof covers 5.8–7.3%
   of N=7/9 candidates because of padding, but replaces only two steps; measure
   it before keeping it. **R5** is proved in a deliberately narrow form but
   covers only about 0.54%, so its best use would be as a free prefix-trie
   skip. **R9 and R10** have sound Lean certificate frameworks, but no
   automatic recognizer; do not count a candidate as pruned until a checker
   can produce and validate the certificate.

The theoretical ceiling from eliminating only R7 simulations is 1.30× at
N=7, 1.18× at N=9, and 1.04× at N=16 if static checking and accounting were
free. Actual observed speedups were 1.35× and 1.22×, because the pruned class
also avoids cycle-detection work and changes the searcher's per-candidate
overhead.
