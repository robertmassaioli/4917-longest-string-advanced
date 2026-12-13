# Prefix replay Node worker pool results

Run on 2026-12-14 on branch `codex/continue-prefix-replay`.

## Benchmark setup

- Prefix: `deadbee`.
- Compared four aligned blocks of `2^24` candidates each, for 67,108,864 candidates total.
- Compared direct whole blocks, direct serial execution of 64 aligned `2^20` shards, and persistent Node `worker_threads` pools processing those same shards.
- The shared runner was invoked with `--threads 5`; worker pools were limited to 1, 2, 4, and 5 workers.
- Repeated each strategy three times. Worker startup and WASM initialization are measured separately from warm pool samples.
- All runs used `/tmp/4917-parallel-candidate-runner.py`.
- All approaches produced identical outcome summaries and tied winner IDs.

## Timings

| Approach | Initialization | Run 1 | Run 2 | Run 3 | Median |
| --- | ---: | ---: | ---: | ---: | ---: |
| Direct, four whole blocks | WASM module: 0.64 ms | 2424 ms | 2429 ms | 2456 ms | 2429 ms |
| Direct, 64 serial shards | included in run | 3683 ms | 3696 ms | 3721 ms | 3696 ms |
| Pool, 1 worker | pool: 7.71 ms | 3696 ms | 3707 ms | 3733 ms | 3707 ms |
| Pool, 2 workers | pool: 7.37 ms | 1925 ms | 1942 ms | 1945 ms | 1942 ms |
| Pool, 4 workers | pool: 7.43 ms | 1043 ms | 1037 ms | 1048 ms | 1043 ms |
| Pool, 5 workers | pool: 7.37 ms | 845 ms | 848 ms | 849 ms | 848 ms |

The pool's one-worker mode is about 1.53× slower than direct whole-block execution. Keep the direct path for one core. Five workers were about 2.86× faster than direct whole blocks and 4.36× faster than serial shards on this sample. Pool startup is small compared with the timed work, but should be paid once and reused for repeated workloads.

Linear scaling from the sample estimates about 41.5 minutes for direct whole blocks, 33.2 minutes with two workers, 17.8 minutes with four workers, and 14.5 minutes with five workers for a complete `2^36` suffix domain. These are projections only; no full-domain run was started. Since the five-worker projection is below 15 minutes, ask before scheduling a monitored full run.

## Correctness and tests

- Node worker-pool tests: 3/3 passed. They cover one-worker parity against direct WASM for leading-zero, `8000000` low-score threshold, and the final aligned `fffffff` block; invalid alignment/range; and merging all 256 candidates and exact tied winner IDs across 16 shards for prefix `38af000`.
- Native CTest: 7/7 passed.
- Benchmark correctness check: direct whole-block, direct serial-shard, and all four pool sizes matched each other's full merged summaries and tied winner ID lists on every repeat.

The test suite checks the final aligned block ending at exclusive suffix boundary `2^36`, which corresponds to the full 64-bit program ID boundary for prefix `fffffff`.
