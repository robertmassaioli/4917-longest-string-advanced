# Seven-nibble prefix replay in WASM (2026-12-14)

This experiment ports the combined C prefix-replay search (lazy untaken jump
operands plus final-decision sibling pruning) to a separate WASM entry point.
It accepts aligned blocks under a seven-hex-nibble program prefix and reports
halt/cycle/prune/error totals plus tied winners by effective program length.
The existing browser evaluator remains unchanged.

## Measurement

The benchmark compared the new search with the existing per-candidate WASM
resume API on the same three disjoint DEADBEE intervals. Each interval had
1,048,576 candidates (one free suffix nibble block of five nibbles), with
module initialization excluded from both timings. Exact outcomes and winner
IDs matched in every interval. Raw output is in
[`wasm-prefix-replay-deadbee-sample-2026-12-14.json`](results/wasm-prefix-replay-deadbee-sample-2026-12-14.json).

| Suffix start | Suffix end (exclusive) | Outcomes (halt / cycle / prune / error) | Prefix replay | Existing per-ID WASM | Speedup |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 (`0x0`) | 1,048,576 | 344,310 / 704,266 / 0 / 0 | 21.67 ms | 1,316.90 ms | 60.8× |
| 305,135,616 (`0x12300000`) | 306,184,192 | 231,747 / 816,829 / 0 / 0 | 80.93 ms | 1,722.76 ms | 21.3× |
| 4,275,044,352 (`0xfed00000`) | 4,276,092,928 | 227,236 / 821,340 / 0 / 0 | 37.56 ms | 1,459.95 ms | 38.9× |

Across the 3,145,728 sampled candidates, the average 1,048,576-ID block took
46.72 ms with prefix replay and 1,499.87 ms with the existing per-ID path.
That is approximately **22.44 million/s** and **0.699 million/s** respectively,
or a 32.1× speedup when weighted across all three blocks. Linear extrapolation
over the full 68,719,476,736-candidate suffix gives approximately **51.0
minutes** for prefix replay and **27.3 hours** for the per-ID path. These are
projections from three disjoint 1M samples, not exhaustive measurements;
execution cost varies by interval. The full WASM range was not run because the
projection is above the 10–15 minute feasibility cutoff.

For context, the saved full-range GPU benchmark processed the same DEADBEE
suffix in **284.8 seconds** at **241.3 million candidates/s**, with zero CPU
fallback. The projected WASM prefix-replay run is about 10.8× slower than that
GPU measurement. The GPU result is exhaustive; the WASM number is only a
sample-based estimate.

## Reproduction

From the repository root:

```sh
emcmake cmake -S c-impl -B build/prefix-wasm -DCMAKE_BUILD_TYPE=Release \
  -DI4917_BUILD_TESTS=OFF -DI4917_BUILD_CLI=OFF
cmake --build build/prefix-wasm --target i4917-wasm-node \
  i4917-prefix-replay-wasm-node i4917-prefix-replay-wasm --parallel 1
node web/browser/benchmarks/benchmark-prefix-replay-wasm.mjs \
  --free-suffix-nibbles=5 \
  --suffix-starts=0x0,0x12300000,0xfed00000
```
