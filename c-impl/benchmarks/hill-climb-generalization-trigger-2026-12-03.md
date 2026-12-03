# Generalisation trigger hill climb (2026-12-03)

## Campaign target and guardrails

- **Target:** reduce elapsed time for the exhaustive length-7 CPU search by at
  least 5% relative to the current repeat-signature default, without changing
  any regular-search result fields.
- **Evaluator:** paired, alternating 5-run length-7 measurements under
  `c-impl/benchmarks/benchmark_queue.py`; baseline is
  `4917-cpp search --length 7 --json --cursor-trigger-repeat`. Candidates use
  the same command with their policy flag. Compare result JSON against
  `--no-generalize` before accepting timings.
- **Guardrails:** Release build and full CTest pass; exact parity for candidate
  count, static pruning, termination counts, best output, winner count, and
  first winner. Every skipped ID interval must still be justified by the
  existing access trace. The heuristic may choose when to trace; it cannot
  certify a skip by itself.
- **Budget:** up to 3 rounds, at most 3 candidates per round, stop after 2
  consecutive rounds without a meaningful improvement.

## Starting point

- Repository: `/Users/robertmassaioli/Code/4917-longest-string-advanced`
- Base worktree: `../cpu-generalized-search`
- Base branch and commit: `codex/cpu-generalized-search`, `68b52af`
- Campaign branch: `codex/hill-climb-generalization-trigger`
- Machine: Apple M4 Pro; Release build.
- Baseline correctness: Release CTest, 7/7 passed.
- Baseline paired run used the same executable for `--no-generalize` versus
  `--cursor-trigger-repeat`, with `benchmark_queue.py`; output fields matched.
  Five-pair medians were 4.587 s and 4.007 s respectively (1.145× throughput,
  12.7% less elapsed time for the current hybrid). Raw samples are in
  `/tmp/hill-baseline.json`.

## Candidate board

| Candidate | Change hypothesis | Success condition | Main cost or risk |
|---|---|---|---|
| Trace the second match | Re-run the second member of an equal-signature pair with tracking instead of fast-running a third candidate; its trace may expose a longer certified suffix. | At least 5% faster than current repeat policy; full parity. | Extra evaluation of the second member; accounting must count it once. |
| Suffix-headroom gate | After a signature match, defer tracing near a low-nibble carry until at least 4 or 8 IDs remain in the current suffix block. | At least 5% faster; full parity. | May miss a useful multi-nibble suffix; threshold is workload dependent. |
| Halt-only trigger | Trigger access tracking only on matching halted signatures, avoiding expensive cycle traces. | At least 5% faster; full parity. | Could miss high-yield cycle regions. |

All candidates touch `c-impl/src/main.cpp` and the generalized-search parity
test. Keep them isolated, and land none unless it wins with guardrails intact.


## Round 1 results

All candidate measurements used `benchmark_queue.py` and the paired evaluator
`python3 c-impl/benchmarks/hill_pair.py`; five alternating pairs per candidate
at length 7. The evaluator compares canonical result fields against
`--no-generalize` before timing and on every pair. The tested baseline was
`--cursor-trigger-repeat`, median 4.070–4.054 s depending on the adjacent
paired capture.

| Candidate | Commit | Baseline median | Candidate median | Candidate / baseline | Result |
|---|---|---:|---:|---:|---|
| Trace second matching candidate | `278c5d7` | 4.070 s | 5.293 s | 1.300× | 30.0% slower; parity passed |
| Halt-only trigger | `05c6aa0` | 4.024 s | 4.306 s | 1.070× | 7.0% slower; parity passed |
| Suffix headroom 4 | `4c3542d` | 4.054 s | 4.173 s | 1.029× | 2.9% slower; parity passed |

Each candidate also passed Release build, all 7 CTests, and length-1–4 parity
checks in its own worktree. None met the 5% improvement target, so none is
accepted. Raw paired samples are checked in under `results/hill-round1-*.json`.

Next round will test a longer matching streak, a cooldown after low-yield
traces, and a strengthened repeated-result signature. These are fresh
hypotheses; do not combine them unless an individual result supports it.

## Round 2 hypotheses

Round 1 produced no improvement, so test three fresh policies from the unchanged
campaign best:

| Candidate | Hypothesis | Cost / risk |
|---|---|---|
| Cooldown after an unproductive trace | A trace that certifies no suffix predicts nearby probes may also be low-yield; wait 4 IDs before re-arming. | Cheap counter; may skip a productive neighboring opportunity. |
| Three-result streak | Require three adjacent equal signatures before tracing the following candidate. | Cheap counter; spends an extra fast run and may miss short useful plateaus. |
| Final-PC signature | Require matching final PC as well as termination/output/steps before tracing. | A few compares; may suppress useful equivalences with different final PCs. |

Use the same Release/CTest guardrails and five alternating length-7 queue pairs
against `--cursor-trigger-repeat`. Parity remains anchored to `--no-generalize`.

## Round 2 results and stop

Five alternating length-7 pairs per candidate, serialized under the shared
benchmark queue. Every candidate passed canonical JSON parity against regular
search, Release configure/build, and all 7 CTests in its own worktree.

| Candidate | Commit | Baseline median | Candidate median | Candidate / baseline | Result |
|---|---|---:|---:|---:|---|
| Cooldown after zero-wildcard trace (4 IDs) | `46a7e31` | 4.006 s | 4.118 s | 1.028× | 2.8% slower; parity passed |
| Three-result streak | `204dd86` | 4.053 s | 4.118 s | 1.016× | 1.6% slower; parity passed |
| Matching final PC | `2b86209` | 4.040 s | 4.100 s | 1.015× | 1.5% slower; parity passed |

Raw paired samples are in `results/hill-round2-*.json`. The campaign target was
not met, and two consecutive rounds produced no meaningful improvement. Per
the stop rule, no candidate is promoted; the repeat-signature policy remains
the campaign best. All six candidate worktrees and branches are retained for
inspection. Nothing was pushed or merged into the starting branch.
