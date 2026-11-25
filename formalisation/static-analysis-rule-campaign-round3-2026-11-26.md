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

## Candidate board and results

Pending Astra idea review and Luna candidate work.
