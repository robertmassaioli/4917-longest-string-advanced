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

