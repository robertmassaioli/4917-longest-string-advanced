# Metal length-9 speed hill climb

## Campaign contract

- **Target:** reduce the default exhaustive Metal length-9 median below the
  previous recorded 52.318 s generalized-search result, while preserving exact
  result and accounting parity.
- **Evaluator:** serial Release runs of
  `4917-metal-search --length 9 --json`, timed with Python
  `time.perf_counter()` and serialized by `benchmarks/benchmark_queue.py`.
  Final candidates receive three runs; compare medians and spread.
- **Guardrails:** exhaustive coverage of 68,719,476,736 programs; exact
  `candidate_count`, `skipped_candidate_count`, static prune/halt/cycle/error
  accounting; score 678, one winner `[8,8,13,1,14,5,2,6,15]`; CTest and Metal
  differential checks pass.
- **Budget and stop:** up to 3 sequential candidates, benchmarked serially on
  the Apple M4 Pro; stop when the <52.318 s target is met or after two rounds
  without a meaningful accepted improvement.
- **Landing target:** `codex/browser-solver-proposal`. The user explicitly
  requested pushing the resulting branch to `origin`; no force push.
- **Baseline commit:** `8c2b3011b115f5fb1091c9d578758f75cf7fec11`.
- **Environment:** Apple M4 Pro, AppleClang 17, macOS, Release Metal build.

## Baseline

The current source was configured and built with `cmake --preset release` and
`cmake --build --preset release --target 4917-metal-search -j 8`. The binary was
copied to `/tmp/4917-metal-search-length9-baseline-8c2b301`. Three serialized
runs used the unchanged length-9 command and passed all result/accounting
assertions.

| Run | Elapsed | Candidate count | Skipped | Best | Winners | First winner |
|---:|---:|---:|---:|---:|---:|---|
| 1 | 55.7147 s | 50,869,816,524 | 17,849,660,212 | 678 | 1 | `[8,8,13,1,14,5,2,6,15]` |
| 2 | 56.0819 s | 50,869,816,524 | 17,849,660,212 | 678 | 1 | `[8,8,13,1,14,5,2,6,15]` |
| 3 | 56.7655 s | 50,869,816,524 | 17,849,660,212 | 678 | 1 | `[8,8,13,1,14,5,2,6,15]` |

Mean 56.1874 s, median 56.0819 s, range 1.0508 s (1.87% of the median).
All runs also reported 13,554,692,916 statically pruned, 45,449,644,251
halted, 5,420,172,273 cycled, zero errors, 64,424,509,440 generalized
candidates, and 49,086,321,618 simulated representatives. The earlier
accepted generalized implementation measured 52.318 s median, which remains
the campaign target.

## Sol's idea board

Sol reviewed the Metal kernel and prior length-9 campaigns. Candidate rankings
are hypotheses, not measured results.

| Rank | Candidate | Hypothesis | Risk / validation |
|---:|---|---|---|
| 1 | Resume exact CPU fallbacks from GPU continuation state | Avoid replaying up to 256 instructions for each of 65,277,552 fallback candidates; carry the complete machine and Brent state. | Larger ABI, preserve complete state and exact step/output signatures; compare resume versus replay over deterministic candidates and GPU budgets 1/2/256. |
| 2 | Bounded cross-batch fallback queue | Keep GPU batches submitted while exact CPU fallback drains. | Queue ownership and generalized cursor ordering; prove discarded/speculative IDs never affect totals. |
| 3 | Pack bounded GPU signatures into 32 bits | Current generalized mode uses a 64-bit signature for every GPU representative. At budget 256, GPU status/steps/output need 21 bits; retain exact CPU fallback signatures in a sparse side list. | Decode bounds and fallback signature ordering; differential checks before full length 9. |
| 4 | Split 64-bit mutable memory into two 32-bit words | Reduce variable 64-bit shifts in Metal instruction execution. | Address boundaries, nibble order, and exact mutable-state equality; extensive differential tests. |
| 5 | Immutable-program CPU cycle table | Replace Brent walks for fallback candidates whose program has no STORE. | Preserve cycle termination and exact signature step count; memory/table setup may outweigh savings. |

R1 screened rank 3 as the narrower implementation. It did not improve the
length-9 runtime, so R2 proceeds with rank 1. Prior rejected/accepted ideas are recorded in
`gpu-search-hill-climb-5-2026-11-25.md` and
`metal-repeat-trigger-generalization-2026-12-04.md`.

## Candidate results

### R1: compact generalized signatures

Commit `dd654c948ba6d4c96cf0a4148ccc83e8e7a3489b` packs GPU status, step count,
and output count into 32 bits for adaptive searches with a GPU budget up to
256. Exact CPU fallbacks keep full-width signatures in a sparse per-worker
side list, merged in slot order before the existing adjacent-signature scan.
Release CTest passed 8/8, including the Metal differential test at budgets 1,
2, 256, and 4096 for lengths 1–3.

Three serialized length-9 runs passed exhaustive accounting and winner checks:

| Run | Elapsed | Candidate count | Skipped | Best | Winners | First winner |
|---:|---:|---:|---:|---:|---:|---|
| 1 | 56.6064 s | 50,869,816,524 | 17,849,660,212 | 678 | 1 | `[8,8,13,1,14,5,2,6,15]` |
| 2 | 56.2999 s | 50,869,816,524 | 17,849,660,212 | 678 | 1 | `[8,8,13,1,14,5,2,6,15]` |
| 3 | 56.3363 s | 50,869,816,524 | 17,849,660,212 | 678 | 1 | `[8,8,13,1,14,5,2,6,15]` |

Median 56.3363 s, mean 56.4142 s, range 0.3065 s. This is 0.2544 s
(0.45%) slower than the fresh baseline median of 56.0819 s, and does not meet
the historical 52.318 s target. All category totals and the unique winner
matched the baseline. **Reject for speed; retain the candidate branch as
evidence.**

### R2: resume exact CPU fallbacks

Commit `1bd3f9c4ed8b5e518fcbd6a7294e8eb07e4a59ea` carries current interpreter
state and the Brent checkpoint through a 40-byte per-candidate side buffer for
pending lanes. The CPU aggregate evaluator resumes from that state. Release
CTest passed 9/9, including replay comparisons at cut points 1/8/64/128/256,
a self-modifying program, and a cycle detected at step 1,647.

Three serialized length-9 runs passed exact exhaustive accounting and winner
checks:

| Run | Elapsed | Candidate count | Skipped | Best | Winners | First winner |
|---:|---:|---:|---:|---:|---:|---|
| 1 | 56.3701 s | 50,869,816,524 | 17,849,660,212 | 678 | 1 | `[8,8,13,1,14,5,2,6,15]` |
| 2 | 56.4492 s | 50,869,816,524 | 17,849,660,212 | 678 | 1 | `[8,8,13,1,14,5,2,6,15]` |
| 3 | 56.2842 s | 50,869,816,524 | 17,849,660,212 | 678 | 1 | `[8,8,13,1,14,5,2,6,15]` |

Median 56.3701 s, mean 56.3678 s, range 0.1650 s. This is 0.2882 s
(0.51%) slower than the fresh baseline median and 4.0521 s slower than the
historical target. All category totals, zero-error status, and the unique
winner matched. **Reject for speed; retain the candidate branch as evidence.**

## Campaign outcome

Neither of the two candidates produced a meaningful speed improvement. The
target of a median below 52.318 s remains unmet. No candidate implementation
is promoted. The `codex/browser-solver-proposal` branch remains on its original
implementation; this campaign report and registry are pushed with that branch
so the measurements and candidate branches remain discoverable.
