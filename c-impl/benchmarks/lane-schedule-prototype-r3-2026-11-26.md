# Metal lane schedule prototype (round 3, idea 10)

## Change

Each complete batch whose size is a multiple of 256 transposes its candidates
as a 16 by N tile. Consecutive groups of 16 GPU lanes then execute programs
with the same final opcode nibble. The kernel writes each result to the
candidate's original slot; host aggregation and winner selection continue to
scan the original batch order. Partial batches keep the original lane order.

`formalisation/Formalisation/LaneSchedule.lean` checks both inverse laws for
the 16 by 16 finite tile, and derives injectivity and surjectivity. The Metal
differential test also checks the exact permutation and inverse over counts
256, 3,840, and 1,048,576, then compares scheduled search aggregates and
captured winner records against the CPU implementation.

## Bounded measurement

Three alternating length-6 Metal searches were run with a 256-step GPU
budget, capture enabled, and 11,273,124 searched candidates per run. The
unscheduled control was the same source built with lane scheduling disabled.
Environment: Apple M4 Pro, 20-core CPU, Metal 3, macOS 15.7.4, AppleClang
17.0.0. The timing field is the program's reported search duration; process
wall time includes startup and shader compilation.
The reported search-time samples were:

| Pair | Scheduled | Unscheduled |
| --- | ---: | ---: |
| 1 | 20.632 ms | 17.315 ms |
| 2 | 11.054 ms | 15.122 ms |
| 3 | 13.649 ms | 13.914 ms |
| Median | 13.649 ms | 15.122 ms |

Every run reported 11,273,124 candidates, 4,455,516 statically pruned,
10,466,218 GPU halts, 806,906 cycles, 11,237 CPU fallbacks, zero errors,
best output 93, two winners, and first winner `[4,8,8,13,2,15]`. The median
was 9.7% lower with scheduling, though the first pair regressed and this
small sample is noisy. It is enough to retain the prototype for later
end-to-end evaluation, not to claim a stable speedup. No length-9 benchmark
was run.

The alternating comparison command was:

```sh
for i in 1 2 3; do
  /tmp/4917-metal-scheduled --length 6 --gpu-step-limit 256 \
    --winners-jsonl "/tmp/lane-pair-s-$i.jsonl" --json \
    >"/tmp/lane-pair-s-$i.out"
  /tmp/4917-metal-unscheduled --length 6 --gpu-step-limit 256 \
    --winners-jsonl "/tmp/lane-pair-u-$i.jsonl" --json \
    >"/tmp/lane-pair-u-$i.out"
done
```

Both binaries were Release builds from this checkout; the control had only
the `lane_schedule` selection changed to `false`.

## Verification

- `cmake --build /tmp/static-rule-r3-l10-build -j4`
- `python3 c-impl/tests/test_metal_search.py --metal /tmp/static-rule-r3-l10-build/4917-metal-search --cpu /tmp/static-rule-r3-l10-build/4917-cpp`
- `cd formalisation && lake build`
