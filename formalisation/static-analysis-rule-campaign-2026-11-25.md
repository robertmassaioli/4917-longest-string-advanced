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
| R5 | A no-store forward prefix reaches opcode 13 whose target is a prior instruction boundary | Never halts; possibly emits output while looping | 2.710% at N=16; up to 15 prefix cells; partial subtree skipping | Higher-cost candidate |
| R6 | `m0 ∈ {13,14}` and `m[m1] = 0` | Jump reaches HALT in two instructions | 0.684% at N=16; two fixed reads and one indexed read | Candidate |
| R7 | No initial opcode 8, 11, or 12 anywhere | Cannot produce output (memory is immutable); halt/cycle need not be classified | `(13/16)^N`, 15.3% at N=9 and 3.61% at N=16; scan/bit mask; sparse class | Candidate; score-only pruning |
| R8 | At N=16, no opcode 0, 11, or 12 | Cannot halt; finite-state machine eventually repeats | 3.61% at N=16; 16-cell scan; requires concrete finite-state proof | Likely high proof cost |
| R9 | A restricted zero-register PC trace using opcodes 1, 2, 7, 13, 14, 15 reaches zero or repeats | HALT with score 0 or a silent cycle | At least 2.34% for N≥3; up to 16 reads/visited bits | Higher-cost abstract interpreter |
| R10 | Immutable-memory reachable CFG contains no reachable STORE and has an
  acyclic control-flow graph; compute a weighted output path bound | All branches halt and output is below a path bound | At least 3.91% for N≥3; up to 16 nodes and 32 edges | Highest implementation cost; score-dependent |

The first experiment round proved R1, the exact short-prefix family R2–R4,
and R7. R7 was integrated into the CPU and Metal searchers and measured on
full searches. The other two proof candidates remain proof-only and are scored
below. The campaign retains the remaining ideas as future candidates.

## Results

### First-round proof results

| Rule | Lean conclusion | Exact coverage at N=7 / 9 / 16 | Static cost / search value | Decision |
|---|---|---:|---|---|
| R1 | Proved: sequential opcodes 1–7 followed by 0 halt silently | 4.827% / 4.855% / 4.861% | Up to 16 reads; matching suffixes form contiguous prefix-tree subtrees | Keep as a proved lemma; not implemented |
| R2 | Proved: second instruction halts; score ≤2 | 2.344% / 2.344% / 2.344% | At most three nibble reads; only prune once incumbent score exceeds 2 | Keep as a conditional score bound |
| R3 | Proved: opcodes 13/14 with operand 0 are a silent fixed loop | 0.781% / 0.781% / 0.781% | Two reads; can classify without cycle detection | Keep as a proved lemma |
| R4 | Proved: opcode 11/12 with operand 2 stores zero into cell 2, then halts | 0.781% / 0.781% / 0.781% | Two reads; saves a two-instruction simulation | Keep as a proved lemma |
| R7 | Proved: if the initial memory contains no 8, 11, or 12, output is always empty | 23.376% / 15.432% / 3.607% | Constant-time bit-plane check; score-zero class | **Accept and implement** |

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
records. The CPU and GPU implementations report statically pruned candidates
separately from simulations. The rule is accepted against the campaign target
on both backends. The outer ID loop still visits each candidate; eliminating
these IDs from iteration entirely is a follow-up optimization.

Verification on the R7 candidate branch: full `lake build`, full C++/Metal
release build, and all six CTest tests passed. A one-cell CPU/Metal search also
agreed on the score-1 winner `[8]`, with 12 statically pruned IDs. The Lean
module includes both the no-output theorem and a proof that `[8]` is a
positive-score witness, justifying omission of score-zero programs from the
winner set.

### Remaining candidates and priority

| Rule | Status | Next evaluation |
|---|---|---|
| R5 | Not proved or benchmarked: no-store prefix reaches a backward unconditional jump | Prove the reachable-prefix invariant and quantify cycles; likely more analysis work than the direct rules |
| R6 | Not proved or benchmarked: initial jump target contains HALT | Prove a two-step halt; compute exact padded-memory coverage before considering implementation |
| R8 | Not proved or benchmarked: length 16 has no HALT or STORE anywhere | Prove memory remains zero-free and execution cannot halt; likely cheap and potentially useful because it also avoids long cycle detection |
| R9 | Not proved or benchmarked: restricted abstract PC trace reaches HALT or repeats | Keep only if a proof can bound the abstract-state check and the measured skip rate justifies it |
| R10 | Not proved or benchmarked: immutable reachable CFG is acyclic and has an output path bound | Defer due to analyzer and proof-certificate cost; compare only after the simple rules |

### Bang-for-buck score

The working score is **measured time saved per candidate-search cost**, with
proof status as a hard gate:

1. **R7 — highest confirmed value.** Its Lean theorem is general over all
   machine states and all finite fuel, the implementation check is a fixed
   bit-plane operation, and the measured full-search wins exceed the 2%
   threshold on CPU and Metal.
2. **R1 — good iterator target.** Its 4.8% class is score zero and each match
   describes a contiguous suffix subtree. A prefix-tree iterator could jump
   directly over those blocks without paying a per-candidate scan.
3. **R8 — high potential at length 16, still a hypothesis.** It may avoid
   cycle detection for nonhalting candidates, but needs its own proof and a
   length-16-targeted cost model.
4. **R2–R4 — cheap recognition, smaller likely return.** R2 has a useful
   score bound only after the incumbent exceeds 2. R3 and R4 terminate or
   cycle in at most two steps, so the machine work saved is small.
5. **R5, R6, R9, R10 — defer.** Their static analyses need more program
   decoding or invariants; establish exact coverage and proof cost first.

The theoretical ceiling from eliminating only R7 simulations is 1.30× at
N=7, 1.18× at N=9, and 1.04× at N=16 if static checking and accounting were
free. Actual observed speedups were 1.35× and 1.22×, because the pruned class
also avoids cycle-detection work and changes the searcher's per-candidate
overhead.
