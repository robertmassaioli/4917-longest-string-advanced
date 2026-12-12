# Backtracking memory and control-flow hill-climb — 2026-12-13

## Campaign definition

- **Target:** improve the current length-7 backtracking median of 4.735 s by at
  least 2% while preserving exact results.
- **Evaluator:** Release `4917-backtracking-search --length 7`, timed as separate
  processes. Run candidates serially and interleave with the campaign baseline;
  use five measured trials per mode after warmup. Compare median wall time and
  report the spread. Compare exact semantic aggregates against
  `4917-cpp search --no-generalize --length 7 --json`.
- **Guardrails:** Release CTest; exact semantic result parity at lengths 1–7;
  for control-flow candidates also preserve transition, cycle-comparison,
  decision, and backtracked-region counters. Do not change benchmark semantics.
- **Budget:** up to three rounds with up to three candidates per round; stop
  after two consecutive rounds without an accepted improvement.
- **Landing:** local `main` contains the prior winner at `af236ba`; campaign
  branch `codex/backtracking-profile-hill-climb-2026-12-13` starts there.

## Baseline and profile

Machine: Apple M4 Pro, macOS 15.7.4, arm64; Apple Clang 17; CMake Release.
The merged baseline passes all seven Release CTest checks.

Unprofiled, three serially interleaved process runs per mode:

| Mode | Wall times | Median |
| --- | --- | ---: |
| Exhaustive C++ | 6.413856, 6.524195, 6.466987 s | 6.466987 s |
| Backtracking C | 4.752052, 4.731910, 4.735199 s | 4.735199 s |

Length-7 outputs match exactly: 193,736,532 candidates, 74,698,924 skipped,
57,921,708 statically pruned, 177,573,128 halts, 16,163,404 cycles, zero
errors, best score 172, 26 winners, first winner `[1,8,10,14,4,1,15]`.
The backtracking run records 1,198,084,047 transitions, 1,087,177,700 cycle
comparisons, 8,055,314 decisions, and 128,885,024 backtracked regions.

macOS `/usr/bin/sample` sampled the Release executable every millisecond for
four seconds. The run took 4.780664 CPU seconds under profiling and produced
2,471 application stack samples. Top stack frames were `known_step` (1,444;
58.4%), recursive `search_branch` (726; 29.4%), and `close_branch` (301;
12.2%). Treat these shares as sampling estimates, not instrumented CPU
counters. `valgrind` is unavailable on this host.

Source and generated-code inspection found no heap allocation in the search.
`branch_state` is 40 bytes on arm64. `search_branch` has a 448-byte frame and
saves x19–x28 plus FP/LR on recursive calls; recursion is entered about 129
million times. `known_step` is a real call per transition and reloads the
global result pointer for transition accounting. Clang already inlines
unresolved-read detection and reuses decoded values; state equality compiles to
two 64-bit comparisons rather than a libc `memcmp` call.

## Idea board

Sol reviewed the profile and source. Candidates start independently from
baseline `af236ba` and use separate worktrees. Shared-hardware timing runs will
be serial.

| Candidate | Hypothesis | Success condition | Main risk |
| --- | --- | --- | --- |
| R1-C1 iterative DFS with reusable sibling frames | Replace up to 129M recursive calls and their 448-byte frames with a bounded explicit frame stack. Preserve only branchpoint snapshot and next sibling; reset Brent checkpoint, power, and distance for each child. | At least 2% lower median; exact result and diagnostic parity. | Incorrectly leaking Brent state or mutated STORE memory between siblings. |
| R1-C2 inline hot transition and outline overflow replay | Remove the per-transition `known_step` call and repeated global counter load; keep rare overflow replay out of the hot function body. | At least 2% lower median; exact parity and unchanged work counters. | Code size, register pressure, or altered `NEEDS_VALUE` side effects. |
| R1-C3 defer terminal winner-ID work | Avoid constructing/reversing full IDs for cycle families and halts that cannot meet the current best. | At least 2% lower median; exact winners and all aggregate counts. | Incorrect lexicographically first included ID or static-pruning accounting. |

Full in-place undo is deferred: avoiding 40-byte snapshots would require
logging/restoring writes, registers, PC, output, and resolved bits, adding
checks to STORE execution. Reusable small snapshots are the lower-risk first
measurement. A compact private state layout may be explored if profile data
continues to show snapshot traffic matters.

## Results

Candidate worktrees and measured results will be recorded below. Candidate
branches are retained after their worktrees are removed.

