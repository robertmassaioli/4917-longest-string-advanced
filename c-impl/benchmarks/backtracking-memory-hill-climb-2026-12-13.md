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

### Round 1

After one warmup per mode, five unprofiled length-7 runs were interleaved in
round-robin order. Every timed JSON result matched the baseline's semantic
fields.

| Mode | Runs (seconds) | Median | Change vs baseline | Outcome |
| --- | --- | ---: | ---: | --- |
| Baseline | 4.669716, 4.717480, 4.657115, 4.676110, 4.701688 | 4.676110 | — | reference |
| R1-C1 iterative DFS | 4.570437, 4.580143, 4.497898, 4.504970, 4.509164 | 4.509164 | 3.57% faster | accepted partial best |
| R1-C2 inline transition | 4.689229, 4.747673, 4.705661, 4.674827, 4.659908 | 4.689229 | 0.28% slower | rejected |
| R1-C3 lazy winner ID | 4.446352, 4.490884, 4.423897, 4.454455, 4.449148 | 4.449148 | 4.85% faster | promoted |

R1-C1's explicit stack preserves branch snapshots and starts a new Brent
checkpoint for each sibling; it matched all baseline diagnostic counters for
lengths 1–7. R1-C2 removed the global result pointer and outlined overflow
replay, but did not produce a measurable gain. R1-C3 defers winner-ID
construction until a halt can change or tie the best score; it passed exact
aggregate parity for lengths 1–7.

R1-C3 was cherry-picked to campaign commit `3b1a204`. The integrated Release
build passed CTest 7/7. A fresh five-run interleaved check against the
unchanged `main` baseline measured 4.424374, 4.447876, 4.438970, 4.413269,
4.418071 s (median 4.424374 s) versus 4.625906, 4.643550, 4.631462,
4.649137, 4.674851 s (median 4.643550 s): **4.72% faster**. Semantic
aggregates matched on every run.

The R1-C3 profile took 4.431432 CPU seconds under `sample`. Its top stack
counts were `known_step` 1,905, `search_branch` 1,029, and `close_branch` 169
out of 3,103 application frames. This is a sampled profile, not a hardware
counter measurement. `close_branch`'s share fell from 12.2% to about 5.5%, in
line with the deferred winner-ID work.

### Round 2 hypothesis

Combine R1-C1's iterative sibling stack with R1-C3's deferred winner-ID work.
The changes target different sampled costs and touch separate control-flow
and terminal-accounting regions. Accept only if the combined branch is at
least 2% faster than the integrated R1-C3 median of 4.424374 s, preserves
exact aggregates and diagnostic counters, and passes Release CTest. Candidate
branch: `codex/backtracking-r2-iterative-lazy-2026-12-13`, based on `3b1a204`.

### Round 2 results and final integrated check

After one warmup per mode, five serial paired trials compared R2 with the
R1-C3 lazy-ID candidate:

| Mode | Runs (seconds) | Median | Change vs R1-C3 |
| --- | --- | ---: | ---: |
| R1-C3 lazy ID | 4.508396, 4.431526, 4.418632, 4.443614, 4.442646 | 4.442646 | — |
| R2 iterative DFS + lazy ID | 4.153120, 4.168405, 4.161868, 4.189289, 4.308083 | 4.168405 | 6.17% faster |

The combined candidate was cherry-picked into campaign commit `a38ae5a`.
Release CTest passed 7/7. Its result and diagnostic fields matched the
recursive lazy-ID implementation at lengths 1–7.

A fresh five-run interleaved comparison of the integrated campaign branch with
the unchanged local `main` baseline measured:

| Mode | Runs (seconds) | Median |
| --- | --- | ---: |
| Local `main` baseline | 4.638649, 4.628769, 4.678804, 4.636836, 4.689339 | 4.638649 |
| Integrated R2 winner | 4.192494, 4.174627, 4.191502, 4.148958, 4.185847 | 4.185847 |

The final winner is **9.76% faster** than local `main` at length 7. Every
timed result matched all semantic aggregates and diagnostic counters.

The integrated R2 sample took 4.232616 CPU seconds. Its 2,289 application
frames were attributed to `known_step` (1,500) and `main` (789); no separate or
recursive `search_branch` frame remained. This supports the control-flow
change. Physical footprint remained 848K (864K peak), the same as the original
profile at this measurement granularity. There is no measured RSS reduction;
the search also has no heap allocation. The profile supports eliminating
recursive call overhead while showing that this length-7 workload does not
expose a process-footprint win from stack reuse.

## Closeout

- **Outcome:** target met; integrated R2 is the best result at length 7.
- **Winner:** `codex/backtracking-profile-hill-climb-2026-12-13` at
  `a38ae5a` before this closeout record; this report and registry are committed
  in the follow-up closeout commit.
- **Accepted:** R1-C1 iterative DFS (partial best), R1-C3 lazy winner ID, and
  R2 composition of both.
- **Rejected:** R1-C2 inline transition (0.28% slower than baseline).
- **Verification:** Release CTest 7/7 on the integrated winner; exact semantic
  and diagnostic parity at lengths 1–7; five-run final timing comparison.
- **Remote:** no pushes or other remote changes.
- **Worktrees:** candidate directories are removed after the closeout commit;
  their branches are retained.

