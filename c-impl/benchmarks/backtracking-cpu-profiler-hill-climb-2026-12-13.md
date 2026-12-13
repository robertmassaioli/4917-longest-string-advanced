# Backtracking CPU Profiler hill-climb — 2026-12-13

## Campaign definition

- **Target:** improve the Release C backtracking search length-7 wall-time
  median by at least 2% from the fresh campaign baseline while preserving the
  complete result and diagnostic fields.
- **Evaluator:** `c-impl/build/make-release/4917-backtracking-search --length 7`;
  one warmup and five measured process runs. Candidates are compared with the
  campaign baseline in interleaved order. Timing uses unprofiled execution.
- **Correctness guardrails:** Release CTest (7 cases); exact semantic-result
  parity against `4917-cpp search --no-generalize --length 7 --json`; exact
  result and diagnostic parity against the current C baseline for lengths 1–7.
- **Profile use:** Xcode Instruments CPU Profiler at length 7 to identify hot
  paths and inspect promoted code. Profiled elapsed time is not used for
  candidate scoring.
- **Budget:** up to three rounds and three candidates per round; stop after
  two consecutive rounds without an accepted improvement.
- **Landing:** campaign branch only; no merge to local `main` was requested.
- **Baseline:** `codex/backtracking-profile-hill-climb-2026-12-13` at
  `86b2d8e`.

## Baseline and profiler evidence

Machine: Apple M4 Pro, arm64; macOS 27.2.1; Xcode/Instruments 27.2; Apple
Clang 21.0.0; CMake Release build. The C and C++ targets were rebuilt with
this toolchain. Current best passed Release CTest 7/7.

After one warmup, five unprofiled length-7 process runs took 3.963500,
3.964946, 3.969410, 3.979320, and 3.973643 seconds (median **3.969410 s**;
range 3.963500–3.979320 s). Backtracking C and exhaustive C++ matched all
shared semantic fields at length 7. The result had 193,736,532 evaluated
candidates, 74,698,924 skipped, 57,921,708 statically pruned, 177,573,128
halts, 16,163,404 cycles, zero errors, score 172, 26 winners, and first
winner `[1,8,10,14,4,1,15]`. Diagnostics included 1,198,084,047 transitions,
1,087,177,700 cycle comparisons, 8,055,314 decisions, and 128,885,024
backtracked regions.

Instruments CPU Profiler recorded the rebuilt Release executable at length 7
to `/tmp/backtracking-cpu-profiler-r2.trace`. The process exited successfully,
reported zero errors, and returned the same aggregate result. The exported
profile contained 17,078 application samples: `known_step` accounted for
10,955 (64.1%) and `main` for 6,123 (35.9%); no recursive `search_branch`
frame was present. These are sampled profile weights, not unprofiled timing
data. A preliminary timing run on the pre-existing executable was discarded
after confirming it had been built with a different compiler.

Sol agents inspected the Instruments export and ARM64 binary. Their
independent findings point to hot transition accounting, scalar cycle-state
comparisons, and repeated original-program scans during terminal-family
accounting.

## Round 1 idea board

Candidates fork independently from baseline `86b2d8e` and run serially on the
same host.

| Candidate | Change and hypothesis | Success condition | Risk |
| --- | --- | --- | --- |
| R1-C1 transition counter batching | Accumulate deterministic-step and/or cycle-comparison counts in local state and flush at Brent checkpoints or branch exits instead of updating shared result counters on every transition. The binary attributes notable work to counter operations inside `known_step`. | At least 2% faster; all counters exact for lengths 1–7, including overflow replay. | Missing or double-counting halt, error, replay, and cycle-detection steps. |
| R1-C2 packed cycle identity | Keep the 16-byte memory array and output count, but lay out the resolved mask, PC, R0, and R1 in an explicitly initialized scalar identity group so equality uses fewer loads/comparisons and snapshots are smaller. | At least 2% faster; exact results/counters lengths 1–7; codegen confirms compact compare. | Packing/extraction may slow interpreter updates; padding and aliasing must be defined. |
| R1-C3 O(1) terminal family metadata | Use DFS depth and a constant powers-of-13 table; track original OUTPUT/STORE presence through sibling frames rather than scanning original nibbles for each closed family. | At least 2% faster; exact family/pruning/winner and diagnostic accounting lengths 1–7. | Runtime STORE writes must not alter original-program metadata; depth/free-cell relation must stay correct. |

## Results

### Round 1

Candidates were built with Apple Clang 21 and passed Release CTest 7/7. For
each length 1–7, every result/diagnostic field matched the pristine baseline
except elapsed time; shared semantic fields also matched exhaustive C++.
Five unprofiled paired trials were interleaved with one warmup per mode. Every
timed JSON result matched baseline semantics.

| Mode | Runs (seconds) | Median | Change vs baseline | Outcome |
| --- | --- | ---: | ---: | --- |
| Baseline R2 | 4.017275, 4.046466, 4.085423, 4.078447, 4.092640 | 4.078447 | — | reference |
| R1-C1 counter batching | 3.969603, 4.012872, 4.031209, 4.035169, 4.044990 | 4.031209 | 1.16% faster | below 2% threshold |
| R1-C2 packed identity | 4.541641, 4.546861, 4.576854, 4.583062, 4.568429 | 4.568429 | 12.01% slower | rejected |
| R1-C3 terminal metadata | 4.080206, 4.099820, 4.085755, 4.125119, 4.168685 | 4.099820 | 0.52% slower | rejected |

The counter candidate moves result aggregation out of the innermost step path,
but its observed gain did not reach the predeclared threshold. Packing cycle
identity made the comparison smaller in generated code, but added field
extraction work in the interpreter and regressed overall time. The terminal
metadata approach preserved accounting but its bookkeeping did not pay off on
this workload. No R1 candidate is promoted.

### Round 2 hypotheses

Sol's follow-up disassembly inspection identified three next experiments:

| Candidate | Change and hypothesis | Success condition | Risk |
| --- | --- | --- | --- |
| R2-C1 batch at Brent boundaries | Remove even the local per-step counter increment from R1-C1; use existing Brent distance/checkpoints to flush both transition and comparison totals, retaining explicit counts in overflow replay. | At least 2% faster; exact counters lengths 1–7. | Off-by-one accounting at checkpoint rollover, halt/error, detected cycles, or overflow. |
| R2-C2 opcode-specific operand checks | Keep the PC check, then resolve operands and indirect targets only in handlers that need them; avoid unconditional short-path PC+2 and redundant LOAD/STORE classification. | At least 2% faster; exact results/counters lengths 1–7. | Must preserve PC → operand → indirect-target check order and error behavior. |
| R2-C3 unresolved-cell sentinel | Represent unresolved memory cells as byte 16 and resolved nibbles as 0–15, removing the separate resolved-mask loads/tests while preserving zero padding. | At least 2% faster; exact results/counters lengths 1–7. | Initialization, read order, root resolution, and Brent state equality must preserve the unresolved-state semantics. |

These candidates are independent and were measured serially against the same
baseline.

### Round 2 results

All three candidates passed Release CTest 7/7 and matched every baseline
result/diagnostic field except elapsed time for lengths 1–7. Shared semantic
fields also matched exhaustive C++. One warmup per mode was followed by five
unprofiled interleaved length-7 trials; each timed output matched the baseline.

| Mode | Runs (seconds) | Median | Change vs baseline | Outcome |
| --- | --- | ---: | ---: | --- |
| Baseline R2 | 4.029125, 4.056941, 4.080281, 4.097832, 4.105209 | 4.080281 | — | reference |
| R2-C1 Brent-boundary counters | 3.935569, 3.962665, 3.959151, 3.974914, 4.002606 | 3.962665 | 2.88% faster | valid improvement; superseded |
| R2-C2 opcode-specific dispatch | 3.801386, 3.806386, 3.830946, 3.846536, 3.849720 | 3.830946 | **6.11% faster** | selected for integration |
| R2-C3 unresolved-cell sentinel | 3.875022, 3.891139, 3.897086, 3.915520, 3.925851 | 3.897086 | 4.49% faster | valid improvement; superseded |

Opcode-specific dispatch is the strongest measured candidate and clears the
predeclared 2% target. It preserves short-op PC updates and delays operand and
indirect-target checks until the corresponding long opcode needs them, while
keeping the required PC/operand/target validation order. The two other round-2
changes also improved timing but were not combined because the target has
already been met and their interaction has not been measured.

The selected candidate was cherry-picked into campaign commit `f44e592`. On
the integrated Release build, CTest passed 7/7, and all JSON result and
diagnostic fields matched the pristine baseline (apart from elapsed time) for
lengths 1–7. Shared semantic fields matched exhaustive C++ at each length.

The integrated binary was recorded with Instruments CPU Profiler to
`/tmp/backtracking-cpu-profiler-final.trace`. It completed length 7 with zero
errors and the expected aggregate result. The export contained 15,920 app
samples: 9,845 in `known_step` and 6,075 in `main`; no recursive
`search_branch` frame appeared. This confirms the profiler works with the
integrated executable. Profiled elapsed time is not used for the score.

For the final integrated check, the pristine baseline was freshly built with
Apple Clang 21 into `/tmp/backtracking-cpu-final-baseline-build`; five
unprofiled interleaved length-7 runs were compared:

| Mode | Runs (seconds) | Median |
| --- | --- | ---: |
| Clang 21 baseline | 4.002373, 4.034027, 4.035853, 4.048765, 4.070335 | 4.035853 |
| Integrated opcode-specific dispatch | 3.773724, 3.768539, 3.779619, 3.810449, 3.813576 | 3.779619 |

The integrated result is **6.35% faster** than the fresh paired baseline and
exceeds the 2% campaign target.

## Length-8 translation check

After the campaign, the integrated Release backtracking search was compared
with the regular exhaustive C++ search, with generalization disabled to
compare exact aggregate counts:

- Regular: `c-impl/build/make-release/4917-cpp search --no-generalize --length 8 --json`
- Backtracking: `c-impl/build/make-release/4917-backtracking-search --length 8`

Three unprofiled paired process runs were interleaved, alternating which mode
ran first. The regular C++ command does not report elapsed CPU time, so the
comparison uses wall time for both. The shared JSON result fields matched on
all three pairs.

| Mode | Wall times (seconds) | Median | Range |
| --- | --- | ---: | ---: |
| Regular exhaustive C++ | 95.116, 97.081, 98.894 | 97.081 | 95.116–98.894 |
| Backtracking C | 58.575, 58.951, 60.157 | 58.951 | 58.575–60.157 |

Backtracking was **39.28% faster** (1.65×) at length 8. Both reported 4.29B
programs in the search space, evaluated 3,273,549,636 candidates, skipped
1,021,417,660, statically pruned 752,982,204, halted 2,960,459,748, and cycled
313,089,888, with zero errors. Both found score 482, 102 winners, and first
winner `[1,8,10,14,4,2,4,15]`. The complete raw output and wall-time data is in
[`backtracking-vs-exhaustive-length8-2026-12-13.json`](results/backtracking-vs-exhaustive-length8-2026-12-13.json).

## Length 9–16 runtime forecast

The following estimates extend the integrated Release C backtracking timings
from lengths 5–8 on the same Apple M4 Pro host. For lengths 5–7, three
unprofiled runs had medians of 0.018282 s, 0.251514 s, and 3.740730 s. At
length 8, the three-run median was 58.950936 s (range 58.575002–60.156688 s).
These correspond to observed per-length runtime multipliers of 13.7575×,
14.8729×, and 15.7592×.

The nominal estimate uses the geometric mean length multiplier, 14.7737×,
anchored at the length-8 median. The lower and upper scenario bounds use the
smallest and largest observed multiplier, anchored at the lowest and highest
length-8 run respectively. They are **scenario bounds, not statistical
confidence intervals**: only four lengths were measured, so future pruning,
CPU, compiler, or memory behavior could move outside this range. Estimates
assume the same binary, machine, and single-process execution mode.

| Length | Lower scenario | Nominal | Upper scenario |
| ---: | ---: | ---: | ---: |
| 9 | 13.4 min | 14.5 min | 15.8 min |
| 10 | 3.08 h | 3.57 h | 4.15 h |
| 11 | 1.77 d | 2.20 d | 2.73 d |
| 12 | 24.29 d | 32.50 d | 42.94 d |
| 13 | 334.11 d | 1.31 y | 1.85 y |
| 14 | 12.58 y | 19.42 y | 29.20 y |
| 15 | 173.14 y | 286.96 y | 460.18 y |
| 16 | 2,381.91 y | 4,239.43 y | 7,252.10 y |

The machine duration becomes impractical beyond about length 12 under this
extrapolation. Length 8's measured 39.28% advantage over exhaustive C++ does
not establish that this relative speedup continues at longer lengths; these
forecasts cover the backtracking implementation only. Raw inputs and
machine-readable estimates are in
[`backtracking-runtime-forecast-lengths9-16-2026-12-13.json`](results/backtracking-runtime-forecast-lengths9-16-2026-12-13.json).

## Closeout

- **Outcome:** target met; round 2 integrated winner is 6.35% faster.
- **Best:** opcode-specific operand dispatch at campaign commit `f44e592`.
- **Accepted:** R2-C2 opcode-specific dispatch.
- **Superseded:** R2-C1 Brent-boundary counter batching (2.88% faster in isolation)
  and R2-C3 unresolved-cell sentinel (4.49% faster in isolation); not combined
  after the target was met.
- **Rejected/below threshold:** R1-C2 packed identity (12.01% slower), R1-C3
  terminal metadata (0.52% slower), and R1-C1 counter batching (1.16% faster).
- **Verification:** integrated Release CTest 7/7; exact result/diagnostic parity
  for lengths 1–7; shared semantic parity at length 8; five-run isolated and
  integrated length-7 comparisons and three paired length-8 comparisons; CPU
  Profiler trace captured and inspected.
- **Remote:** campaign branch pushed to origin; `main` was not updated.
- **Worktrees:** candidate directories are removed during closeout after the
  evidence is recorded; candidate and campaign branches are retained. Final
  code is not merged into local `main`.
