# Demand-driven backtracking hill-climb — 2026-12-12

## Campaign definition

- **Target:** at length 7, achieve at least a 5% repeatable median end-to-end
  wall-time improvement over `4917-cpp search --no-generalize`, with all exact
  aggregate results and the first winner matching.
- **Evaluator:** Release executables built from the campaign baseline; use
  length 7 as the primary score and run exhaustive and demand-driven C three
  times each. Also compare access-region and cursor generalization as context.
  Compare all result fields except elapsed time and algorithm-specific
  diagnostics. Accept an optimization only when its median is at most 5.91 s.
- **Guardrails:** exact candidate/skip/prune/halt/cycle/error counts, best
  score, winner count, and lexicographically first winner; existing CMake
  Release CTest suite; no changes to benchmark semantics; retain experiment
  branches and do not push.
- **Budget:** up to three rounds and three candidates per round; stop after two
  consecutive rounds without an accepted improvement. Round 1 starts with
  three distinct optimizations informed by the Sol ideation review.
- **Landing:** campaign branch `codex/backtracking-hill-climb-2026-12-12` from
  baseline `e6309c1f494cb78735512d209abe9f44654cd8cd`. No merge into main is
  authorized by this request.

## Baseline

Machine: Apple M4 Pro, macOS 15.6 / Darwin 24.6.0, arm64. Compiler: Apple
Clang 17.0.0. CMake 4.4.5. Configuration: `cmake --preset release`,
`cmake --build --preset release -j 8`. The seven existing CTest checks passed.

Benchmark command forms, from `c-impl/`:

```sh
./build/make-release/4917-cpp search --no-generalize --length N --json
./build/make-release/4917-cpp search --generalize --length N --json
./build/make-release/4917-cpp search --generalize-cursor --length N --json
./build/make-release/4917-backtracking-search --length N
```

The Python harness launched each command as a separate process, measured
`perf_counter()` wall time, and ran five trials for lengths 3–5 and three for
length 6. The result fields agreed exactly across modes at every length.

| Length | Exhaustive median (range) | Access-region median | Cursor median | Demand-driven C median | Backtracking / exhaustive |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 3 | 2.732 ms (2.457–3.571) | 2.675 ms | 2.555 ms | 2.488 ms (2.295–7.707) | 0.91× |
| 4 | 3.444 ms (3.222–3.595) | 4.698 ms | 4.735 ms | 7.770 ms (6.625–7.968) | 2.26× |
| 5 | 20.319 ms (19.695–21.231) | 34.372 ms | 31.747 ms | 77.497 ms (73.373–82.649) | 3.82× |
| 6 | 342.464 ms (341.868–344.504) | 523.757 ms | 500.388 ms | 1276.971 ms (1271.267–1312.772) | 3.73× |

Backtracking narrowly wins at length 3, where startup cost dominates, then loses
at lengths 4–6. It performs 178,248,127 measured transitions at length 6
versus 11,273,124 exhaustive candidates; cycle detection and replay dominate.
The first-round search should target that work while preserving cycle proof and
exact terminal-family accounting.

At length 7, a single exploratory run took 6.414 s for exhaustive search and
17.991 s for demand-driven C; all reported aggregates matched. The fixed
three-run baseline is:

| Mode | Individual wall times | Median |
| --- | --- | ---: |
| Exhaustive | 6.153, 6.222, 6.391 s | 6.222 s |
| Demand-driven C | 19.312, 17.496, 17.256 s | 17.496 s |

Both modes returned 193,736,532 candidates, 177,573,128 halts, 16,163,404
cycles, zero errors, best score 172, 26 winners, and first winner
`[1,8,10,14,4,1,15]`. The backtracking command reported 2,700,394,152
transitions. The repeatable 5% acceptance threshold is 5.91 seconds (95% of
the exhaustive median).

## Idea board

Sol reviewed the implementation and proposed three independent hypotheses.
Candidate branches and worktrees were created from the same baseline before
implementation. Each candidate must record its measured result, correctness
status, and commit below.

| Candidate | Hypothesis | Outcome |
| --- | --- | --- |
| R1-C1 trusted inline interpreter | Replace per-step public `i4917_step()` validation/event setup with a local step using machine invariants. | Promoted as partial best: 7.705 s, 24.5% slower than exhaustive; exact parity passed. Target remains unmet. |
| R1-C2 online Brent detection | Replace speculative Floyd plus replay with one-pass cycle detection on the actual branch state. | Rejected as standalone: 10.481 s, 69.3% slower than exhaustive; exact parity passed. |
| R1-C3 incremental family accounting | Carry static eligibility and multiplicity, precompute powers, and skip fully assigned static rejects early. | Rejected: 13.224 s, 113.6% slower than exhaustive; exact parity passed. |

## Results

### Round 1 (baseline `e6309c1`)

Timed serially on the same Apple M4 Pro Release environment as the baseline,
three process runs per mode, interleaved to reduce order effects. All candidates
matched every semantic field at length 7: candidate count, search space,
skipped and statically pruned counts, halt/cycle/error totals, best score,
winner count, and first winner.

| Mode | Runs (seconds) | Median | Versus exhaustive | Versus backtracking baseline | Transition work |
| --- | --- | ---: | ---: | ---: | ---: |
| Exhaustive | 6.069, 6.258, 6.190 | 6.190 | — | — | — |
| Backtracking baseline | 17.496, 17.256, 19.312 | 17.496 | 2.83× slower | 1.00× | 2,700,394,152 |
| R1-C1 inline interpreter | 7.705, 7.676, 7.724 | 7.705 | 1.24× slower | 0.44× | 2,700,394,152 |
| R1-C2 online Brent | 10.481, 9.998, 10.615 | 10.481 | 1.69× slower | 0.60× | 1,198,084,047 |
| R1-C3 family accounting | 13.224, 12.962, 13.593 | 13.224 | 2.14× slower | 0.76× | 1,786,855,026 |

No candidate met the target of at most 5.91 seconds. C1 and C2 affect
independent costs (cost per transition and number of transitions) and each
meaningfully improved the demand-driven baseline, so the Sol recommendation
is to evaluate their combination as a fresh Round 2 candidate. C3 did not
show enough promise to carry forward.

Round-by-round candidate measurements, exact parity evidence, and promotion
decisions will be appended here. Candidate worktree paths and retained branch
names are indexed in `hill-climb-registry.md`.

### Round 2 hypotheses

Sol recommends three independent candidates, each composed from the original
baseline plus R1-C1's validated local interpreter and one additional idea:

| Candidate | Hypothesis | Success condition | Main risk |
| --- | --- | --- | --- |
| R2-C1 inline interpreter + Brent | Combine lower per-transition cost with fewer transitions. | At most 5.91 s, exact result parity. | Combined effects may overlap; ensure the online detector uses the local interpreter and retains overflow fallback. |
| R2-C2 inline interpreter + family accounting | Reduce interpreter cost and terminal-family bookkeeping together. | At most 5.91 s, exact result parity. | Static eligibility and initial assignment bookkeeping must remain exact. |
| R2-C3 fused demand interpreter | Decode each instruction once, check only needed values, and avoid assigning operands of untaken conditional jumps. | At most 5.91 s, exact result parity. | `NEEDS_VALUE` must leave the state untouched; omitted cells still affect family accounting. |

The integrated R1-C1 change is campaign commit `d440232`. Its Release build
passed CTest 7/7, and exact parity against exhaustive was rechecked at every
length from 1 through 7. These new candidates all start from that verified
campaign commit. Benchmark them serially against the same length-7 exhaustive
command.
