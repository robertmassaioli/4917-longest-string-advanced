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

The first experiment round will compare R1, the exact short-prefix family
R2–R4, and R7. R5 is the next candidate if those results leave room in the
campaign budget. Every actual measurement will be recorded below, including
failed proofs or regressions.

## Results

No candidate has been accepted yet.
