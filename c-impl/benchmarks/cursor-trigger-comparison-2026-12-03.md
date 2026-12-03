# Adaptive cursor trigger comparison (2026-12-03)

## Setup

Compared five opt-in hybrid policies against the regular length-7 search on
the same Apple M4 Pro. Every timed capture used
`benchmarks/benchmark_queue.py` and alternated baseline/candidate order. Each
policy first passed a JSON result-field parity check against the regular
search. The candidates also passed the Release CTest suite (7/7) in their
worktrees.

Baseline executable: commit `b5f25b1`, regular
`4917-cpp search --length 7 --json`. Initial comparisons used three paired
runs per policy. The winner received a separate five-pair confirmation. The
ratios below use each comparison's own paired median because the baseline
capture varied slightly over the campaign.

## Results

| Trigger policy | Candidate option | Baseline median (s) | Candidate median (s) | Relative time | Result |
|---|---|---:|---:|---:|---|
| Two adjacent matching result signatures | `--cursor-trigger-repeat` | 4.661 (five-pair confirmation) | 4.096 | 0.879× elapsed; 1.138× throughput | **12.1% less elapsed time** |
| Matching 16-value low-nibble block | `--cursor-trigger-nibble-block` | 4.709 | 6.105 | 1.297× | 29.7% slower |
| Short halted execution hint | `--cursor-trigger-early-stop` | 4.763 | 6.816 | 1.431× | 43.1% slower |
| Probe every 256 candidates; require a certified class of at least 4 | `--cursor-trigger-break-even` | 4.728 | 6.275 | 1.327× | 32.7% slower |
| Per-region learned yield history | `--cursor-trigger-region-history` | 4.858 | 6.898 | 1.420× | 42.0% slower |

The repeat-signature candidate's five pairs were:

| Pair | Baseline (s) | Candidate (s) |
|---:|---:|---:|
| 1 | 4.640 | 4.078 |
| 2 | 4.647 | 4.104 |
| 3 | 4.785 | 4.116 |
| 4 | 4.744 | 4.096 |
| 5 | 4.661 | 4.091 |

Its median throughput was `1.138×` baseline (about 12.1% less elapsed time). The hybrid
simulated 115,468,370 representatives and covered all 251,658,240 nonzero
length-7 IDs, while preserving the regular search's candidate, pruning,
termination, best-output, winner-count, and first-winner fields.

## Decision

The two-adjacent-signature trigger was the only policy faster than regular
search in this benchmark. It is the candidate to retain for further work. The
repeat-signature mode is now the default on the active CPU-search branch;
`--no-generalize` selects regular candidate-by-candidate search. Early-stop and
break-even remain opt-in modes.
The nibble-block and region-history implementations remain in their separate
worktrees and branches because their cursor-loop changes overlap with the
integrated modes. They should not be enabled based on these measurements.
These timings are one machine's length-7 result and should be
rechecked at other lengths before generalizing the result.
