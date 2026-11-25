# Static pre-run rules: hill-climb round 2

## Campaign definition

- **Base / current best:** `codex/static-pre-run-rules` at `13e4057` (R7
  score-zero pruning is implemented).
- **Campaign branch:** `codex/static-pre-run-rules-round2` at
  `/Users/robertmassaioli/Code/4917-longest-string-advanced.worktrees/static-pre-run-rules-round2`.
- **Target:** find a new Lean-verified static rule that reduces exact search
  wall time while preserving the exhaustive winner set and accounting.
- **Evaluator:** CPU full search at length 7 and Metal full search at length
  9; three serial runs each; report median. Winner capture remains enabled.
- **Guardrails:** every skipped score class needs a Lean theorem or a Lean
  checked score upper bound; all result fields and tied winners must match;
  full Lean build and all six CTest checks must pass.
- **Acceptance:** at least 2% median wall-time improvement on one backend,
  no more than 1% regression on the other, and exact output/counter agreement.
  Candidate evaluation count and static-check overhead are recorded too.
- **Budget:** up to 3 rounds, at most 3 candidate proofs per round; stop after
  two consecutive rounds without a qualifying improvement. GPU benchmarks
  run serially.
- **Landing:** this campaign branch only. No merge to `main` and no push.

## Fresh baseline

The campaign started clean at `13e4057`. Full `lake build`, Release C++/Metal
build, and all six CTest checks passed before measuring.

| Evaluator | Runs (seconds) | Median | Exact result |
|---|---|---:|---|
| CPU length 7 | 3.943657, 3.967312, 3.979706 | 3.967312 | score 172; 26 winners; `[1,8,10,14,4,1,15]` |
| Metal length 9 | 58.648342, 58.706265, 58.762844 | 58.706265 | score 678; 1 winner; `[8,8,13,1,14,5,2,6,15]` |

Length 7 reports 193,736,532 simulator candidates and 57,921,708 R7 skips.
Length 9 reports 54,635,740,788 simulator candidates and 9,788,768,652 R7
skips. The Metal runs used the default 256-step GPU budget and mandatory
provisional-winner capture, directed to a temporary output file.

## Sol-generated candidate board

Coverage estimates are uniform-vector estimates and may overlap R7. They are
not measured speedups. The initial experimental ranking is based on likely
incremental coverage, proof tractability, and checker cost.

| Rule | New hypothesis | Lean target / limitations | Approximate extra coverage beyond R7 | Initial priority |
|---|---|---|---:|---|
| S1 | Decode reachable straight-line instructions from PC 0; allow 0–10, reject executed jumps and STORE, and stop at HALT or padded zero. | Prove termination and score ≤`2*ceil(N/2)` for N≤14. N=15 is unsafe: a two-byte instruction at cell 14 can wrap to PC 0. The score bound only prunes when the incumbent is larger. | 11.54% at N=7; 10.90% at N=9 | First |
| S2 | Walk the reachable PC graph when only 0–10 and unconditional jump 13 are encountered; memory and PC behavior are independent of registers. | Prove a 16-node visited-mask checker classifies halt versus cycle and computes output score on a halting path. STORE/JZ/JNZ invalidate the simplification. | 6.01% at N=7; 4.01% at N=9 | Second |
| S3 | Restrict every memory nibble to `{0,4,6,7,10,11,13,14,15}`. R0 stays zero, STORE-R0 only writes zero, and OUTPUT cannot be created. | Prove no output for all fuel; initial R0=0 is required. Allowing opcode 1/2/3/5/9/12 can invalidate it. A broadword alphabet test can share R7 bit planes. | 0.96% at N=7; 0.35% at N=9 | Third, cheap check |
| S4 | Symbolically execute a prefix of at most three instructions when all targets and operands are known in that prefix; suffix bytes are irrelevant after a proved halt. | Prove a prefix-completion theorem. STORE into unspecified suffix and indirect aliases are counterexamples; coverage depends on a finite template catalog. | Unknown; likely low single digits | Defer pending theorem shape |
| S5 | Straight-line execution with STORE only to already-passed cells. | Prove stores cannot affect future decoding and bound output by the number of reachable OUTPUT instructions. Future-cell stores and wraparound are counterexamples. | Estimated below 1% at N=9 | Defer; overlaps S1 |
| S6 | Programs ending in a zero nibble have the same reset behavior as their prefix with that final nibble removed. | Prove `initialState` equivalence. Prune only when a formal upper bound for the shorter length is below a known longer-length witness; otherwise ties can be lost. | 6.25% of IDs have trailing zero | Defer; needs cross-length optimality certificates |
| S7 | Quotient OUTPUT literal values by decimal-width class if the operand byte is used only as an OUTPUT literal. | Prove output-character score and termination invariance, then expand equivalent representatives for winner reporting. Executable/data/jump/LOAD/STORE aliasing is a counterexample. | Up to 10× or 6× for independently proven literals | Defer; alias checker likely costly |
| S8 | Replace R1 increment/decrement opcodes 4/6 with NOP when R1 is dead. | Prove behavior and score preservation under def-use conditions, excluding OUTPUT, LOAD-R0, and jump-operand reads of changed cells. This is related to existing R1 erasure work but adds a stronger static recognizer. | Unknown; potentially broad | Defer; alias analysis |
| S9 | For length 16, constrain execution to even PCs with two-byte opcodes and even jump targets; HALT may exist only at odd addresses. | Prove no halt under no-STORE and parity-closed fallthrough/jumps. Any odd target, STORE, or short-program padding invalidates it. | Estimated below 0.01% | Low priority; narrow long-cycle case |
| S10 | Initial opcode 13 jumps to address `t≥2`, where cell `t` is opcode 13 and cell `t+1` contains `t`; this is a silent two-state cycle. | Prove the fixed two-PC cycle. Changing either jump target breaks it; other memory is irrelevant. | About 0.02% at N=16 before overlap | Low priority; proof canary |

## Round results

No new candidate has been integrated or measured yet. The first proof round is
testing S1–S3 in isolated worktrees. The evaluator and acceptance bar above
remain fixed for each candidate and for any combined implementation.
