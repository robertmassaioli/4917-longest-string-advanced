# CPU tree search hill climb, 2026-12-27

- **Target:** at least 2x the baseline prototype's score on the fixed evaluator (so at least 5.1x today's search).
- **Evaluator:** `c-impl/experiments/tree-search/run.sh`, which runs 64 random blocks of 2^24 programs (seed 777) with today's search and the candidate, one after the other in the same thread. Score is total time today divided by total time for the candidate.
- **Confirmation:** other seeds and larger blocks (2^28 programs), chosen before seeing the results.
- **Guardrails:** halted, cycled and pruned totals, output sum, and best score, count and ID digest for every winner length must match today's search on every block.
- **Budget:** 3 rounds, about 3 candidates each; stop after 2 rounds without a gain.
- **Machine:** Apple M4 Pro on mains power, 8 threads, Apple clang 21, `-O3 -flto`.
- **Scope:** experiment only. Nothing in the product uses this code.
