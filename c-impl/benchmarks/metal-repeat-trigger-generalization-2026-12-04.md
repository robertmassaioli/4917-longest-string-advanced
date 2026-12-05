# Metal repeat-trigger generalization benchmark

## Change

The Metal search uses repeat-signature cursor generalization by default. It
compares adjacent result signatures (termination, steps, and output count);
after a match it traces a representative with the existing CPU memory-access
generalizer, then skips the certified contiguous wildcard suffix. Pass
`--no-generalize` to run the ordinary candidate-by-candidate search, which
retains per-winner JSONL logging. Generalized mode omits that log because one
representative can stand for many candidate IDs; pass `--winners-jsonl` only
with `--no-generalize`.

The generalized path keeps the Metal kernel for batch execution. It stores the
exact step/output signature in a compact 64-bit result and keeps one batch
prefetched while the host classifies the previous batch.

## Length-9 result

Three alternating baseline/candidate pairs ran through the shared benchmark
queue on the same machine. The baseline is the unmodified Metal search from
commit `108034d`; the candidate is this worktree's generalized path. The
benchmark checks the search space, exhaustive status, best output, winner
count, and first winner for exact parity. Both runs also pass their internal
candidate-accounting checks.

| Mode | Median elapsed | Paired runs |
| --- | ---: | --- |
| Baseline | 54.137 s | 54.444, 53.782, 54.137 s |
| Generalization (default) | 52.318 s | 52.090, 52.318, 52.321 s |

That is a 3.36% reduction in elapsed time; all three pairs favored
generalization by 2.72–4.32%.
Both modes report an exhaustive search, best output length 678, one winner,
and first winner `[8,8,13,1,14,5,2,6,15]`.

Generalization changes the amount of work credited to each reporting category.
For example, `candidate_count` is 50,615,380,184 in the baseline and
50,869,816,524 with generalization; `statically_pruned` is 13,809,129,256 and
13,554,692,916 respectively. `halted` and `cycled` totals differ by the same
accounting shift. These fields describe this run's static-prune decisions and
differ because cursor jumps alter when the GPU learns the single-output cap.
In both runs, `candidate_count + skipped_candidate_count` equals the full
68,719,476,736-program space, and halted/cycled/error totals sum to
`candidate_count`.

The candidate accounted for 64,424,509,440 IDs through GPU batches and
generalized families, using 49,086,321,618 simulated representatives. The
baseline's length-9 provisional winner JSONL has been preserved at
`benchmarks/results/metal-generalization-baseline-winners-length9.jsonl`.

## Verification

- Release build succeeded.
- CTest passed 7/7, including Metal differential checks against regular CPU
  search and generalized-versus-regular Metal parity at lengths 1–3.
- The paired length-9 benchmark verified best-output and winner parity.

## Reproduction

Build this revision in Release mode and run:

```sh
python3 c-impl/benchmarks/benchmark_queue.py --label metal-generalization-length9 -- \
  python3 c-impl/benchmarks/metal_generalization_pair.py \
  /path/to/baseline/4917-metal-search \
  c-impl/build/make-release/4917-metal-search 9 3 \
  c-impl/benchmarks/results/metal-generalization-length9-paired-3.json
```

The raw paired outputs and timings are in
`benchmarks/results/metal-generalization-length9-paired-3.json`.
