# Static pre-run rules: hill-climb round 3

## Campaign definition

- **Base / current best:** `codex/static-pre-run-rules-round2` at `e606a24`.
- **Campaign branch:** `codex/static-pre-run-rules-round3` in the
  `static-pre-run-rules-round3` worktree.
- **Target:** find a new Lean-verified static rule that reduces exact search
  wall time while preserving the exhaustive winner set and accounting.
- **Evaluator:** CPU full search at length 7 and Metal full search at length
  9; three serial runs per candidate, compare medians. Winner capture remains
  enabled for Metal.
- **Guardrails:** each skipped class needs a Lean theorem or Lean-checked
  output upper bound; exact winner/result and accounting fields must match;
  full Lean build, Release build, and all six CTest checks must pass.
- **Acceptance:** at least 2% median wall-time improvement on one backend,
  no more than 1% regression on the other, and exact result/counter agreement.
- **Budget:** at most 3 rounds and 3 Luna implementation candidates per round;
  stop after two consecutive rounds without a qualifying improvement. Metal
  benchmarks run serially on the shared GPU.
- **Landing:** this campaign branch only. No merge to `main` and no push.

## Fresh baseline

The campaign starts at `e606a24`, the round-2 branch with no uncommitted
changes. Before timing, `zsh -ic 'lake build'` passed (27 jobs), and the
Release CMake build plus all six CTest checks passed.

| Evaluator | Runs (seconds) | Median | Exact result |
|---|---|---:|---|
| CPU length 7 | 3.972924, 4.005465, 4.021250 | 4.005465 | score 172; 26 winners; `[1,8,10,14,4,1,15]` |
| Metal length 9 | 59.937135, 59.948383, 59.817355 | 59.937135 | score 678; 1 winner; `[8,8,13,1,14,5,2,6,15]` |

Each CPU run was exhaustive with 193,736,532 simulator candidates,
57,921,708 statically pruned, zero errors, and 26 tied winners. Each Metal
run was exhaustive with 54,635,740,788 simulator candidates, 9,788,768,652
statically pruned, zero errors, and a 311-entry provisional candidate log.
The Metal command used `--gpu-step-limit 256` and wrote each log to a separate
temporary file under `/tmp`.

## Idea-generation and implementation protocol

An Astra agent is preparing ten new static-analysis ideas, explicitly
screened against round-1 checks S1–S10 and the retained R7 leading-zero score
bound. After reviewing the ideas, select at most three promising, distinct
candidates. Each Luna implementation agent gets its own worktree based on
this campaign branch and a bounded proof/implementation task. Candidate
branches are benchmarked serially against the fixed baseline, then accepted
or rejected using the criteria above. Failed branches/worktrees are retained
for auditability.

## Astra-generated candidate board

Coverage below is an estimate over uniform program vectors, not a measured
speedup; recognizer restrictions and overlap reduce the realized count.
Candidates 1–3 were selected for the first implementation round.

| # | Candidate idea | Proof / safety conditions | Expected opportunity and cost |
|---:|---|---|---|
| 1 | Decode candidate memory with a fixed SWAR nibble permutation instead of a length-dependent loop. | Prove equivalence to the current encoding for every valid ID and length; special-case length 16 and preserve zero padding. | Applies to every candidate; fixed mask/shift work may help CPU and Metal. |
| 2 | In immutable memory with exactly one `OUTPUT` nibble, bound every halting score by 512. | No `STORE`; prove each visit to the sole output address has a distinct `(R0,R1)` key (256 keys), and each output adds at most two characters. Prune only below an incumbent strictly greater than 512. | Raw no-STORE/exactly-one-8 opportunity about 10.8% at length 9, before incumbent and overlapping checks; low-cost bit masks; expected mainly on Metal length 9. |
| 3 | Quotient safe programs by independent modulo-16 register negations. | Prove stepwise bisimulation; recognize immutable, LOAD/STORE-free programs with safe instruction/data roles; handle stabilizers and expand winner orbits. | Up to 75% of a restricted class with at least one `OUTPUT` removed; raw conservative class estimate about 6.1% at length 7 and 4.1% at length 9. Decode once per family. |
| 4 | Collapse initial memory bytes overwritten before any read. | Prove relational prefix convergence; account for instruction fetches, operands, control dependencies, and indirect reads. | Each certified killed byte reduces 16 initial values to one; template discovery cost, likely amortized. |
| 5 | Merge initial `LOAD` operands that address equivalent zero-padded cells. | Prove continuation noninterference for the operand cell; reject suffixes that later read or overwrite it differently. | Raw upper opportunity about 6.25% at length 7 and 4.69% at length 9 before safety restrictions. |
| 6 | Remove the unobserved operand of an initially untaken `JNZ`. | Reset `R0=0` makes the first branch fall through; prove the operand cell is never later observed or fetched as code. | Raw upper saving 5.86% before continuation restrictions; prefix-family check. |
| 7 | Solve recognized single-counter loops by modular arithmetic. | Prove body summary and first-hit solution of `r0 + k*d = 0 mod 16`; reject extra branches, memory ops, and alternate entries. | Unknown coverage; a small structural check may replace many simulated iterations. |
| 8 | Canonicalize commuting register instructions within safe basic blocks. | Lift existing instruction commutation to whole-program behavior; prove no jump enters the block and code bytes are not read as data. | Potential factorial reduction for restricted register blocks; role analysis may be costly. |
| 9 | Specialize the first reset-state transition in the enumerator. | Prove each specialized successor equals one ordinary machine step and preserve exact cycle bookkeeping and winner logging. | Applies to all candidates after leading-zero pruning; one dispatch and bookkeeping step saved. |
| 10 | Reorder GPU lanes within original batches by static execution class. | Prove permutation/inverse is bijective and scatter results back to original slots; preserve batches and aggregate order. | Applies to all GPU candidates; may reduce divergence, but bucketing overhead can erase gains. |

## Candidate results

Pending implementation and serial evaluation. Every candidate must preserve
the complete result and accounting contract, including ties and provisional
winner capture. Failed worktrees are retained.
