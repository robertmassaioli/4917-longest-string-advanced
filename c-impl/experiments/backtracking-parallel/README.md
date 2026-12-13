# Five-core backtracking comparison

## Result

The primary score is length-8 wall time with exactly five search workers.
Static root partitioning wins that comparison at **14.617 s** median. This is
4.03× faster than the recorded single-thread backtracking length-8 median of
58.951 s. Its first-cell roots are distributed round-robin among five workers;
each worker maintains private counters and the results are reduced at join.

Prefix replay is second at length 8 (15.922 s median), but wins the length-9
tiebreak by a small margin. If length 9 matters more than the declared
length-8 primary score, prefix replay is the candidate to investigate further.

| Approach | Length 8 observations (s) | Median | Length 9 observations (s) | Outcome |
| --- | ---: | ---: | ---: | --- |
| Static root partition | 14.657, 14.617, 14.609 | **14.617** | 231.527, 231.596, 229.564 | **Winner for length 8** |
| Prefix replay | 15.886, 16.446, 15.922 | 15.922 | 229.359, 227.941, 225.530 | 1.55% faster at length 9 |
| Adaptive frontier | 22.930, 21.600, 22.380 | 22.380 | — | Rejected |
| Centralized dynamic queue | 31.564 (one screen) | 31.564* | — | Rejected |
| Work stealing | 189.780 (one screen) | 189.780* | — | Rejected |

`*` One-run screening observation, not a reliable multi-run median. Repeats
were skipped because these candidates were substantially slower than the
current best. For all length-9 trials, both candidates returned identical
canonical aggregate fields: 54,635,740,788 candidates, 48,603,029,832 halts,
6,032,710,956 cycles, zero errors, best score 678, one winner, and first
winner `[8,8,13,1,14,5,2,6,15]`.

## Method and correctness

All candidate searches used exactly five pthread workers, passed
`--threads 5`, ran unprofiled on the same Apple M4 Pro / arm64 machine, and
were serialized by `/tmp/4917-parallel-candidate-runner.py`. The runner's
process lock prevents candidate tests and timed runs from overlapping. macOS
chooses which physical cores execute those threads; this experiment fixes the
worker count, not CPU affinity.

Every candidate matched the canonical semantic result for lengths 1–8,
including candidate-space and termination counts, score, winner count, and
first winner. The Release build and serial CTest passed 7/7 for each candidate
and again after every branch merge. Work stealing was stopped after its first
length-8 run clearly missed the screening target; its one-run time is recorded
without claiming a three-run median. The centralized queue screen retained
the wall time but not the candidate stdout; its independent parity checks
passed and its JSON notes this limitation.

The length-9 tiebreak used three unprofiled runs per finalist, alternating
candidate order across the repeated trials. Raw timings and result JSON are in
[`length9-static-vs-prefix-tiebreak-2026-12-13.json`](results/length9-static-vs-prefix-tiebreak-2026-12-13.json).

Candidate sources and length-8 evidence:

- [Static root partition](static_partition.c) · [results](results/static_partition.json)
- [Prefix replay](prefix_replay.c) · [results](results/prefix_replay.json)
- [Adaptive frontier](adaptive_frontier.c) · [results](results/adaptive_frontier.json)
- [Centralized dynamic queue](global_queue.c) · [results](results/global_queue.json)
- [Work stealing](work_stealing.c) · [results](results/work_stealing.json)
