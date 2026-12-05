# Initial WebGPU range-search measurements

Recorded 2026-12-05 on an Apple M4 Pro using Playwright bundled Chromium 159
headless with Chromium's Metal adapter enabled (`--enable-unsafe-webgpu
--use-angle=metal`). The shader dispatches up to 8,192 candidate IDs per batch;
candidates still running after 256 instructions are completed by the exact
packed WASM aggregate evaluator.

Each GPU search was run once. The CPU comparison below uses the repeated timing
measurements in [the initial CPU baseline](INITIAL_BASELINE.md), so small-space
ratios are directional rather than statistically matched. Timings exclude page
startup and WASM loading. Raw GPU output is in
[chromium-webgpu-metal-2026-12-05.jsonl](chromium-webgpu-metal-2026-12-05.jsonl).

| Length | CPU baseline | WebGPU + CPU completion | Relative throughput | IDs classified on GPU / completed by WASM | Best result matches CPU |
|---:|---:|---:|---:|---:|:---|
| 1 | 0.186 ms | 2.500 ms | 0.07× | 15 / 0 | Yes |
| 2 | 0.296 ms | 2.200 ms | 0.13× | 240 / 0 | Yes |
| 3 | 1.420 ms | 2.700 ms | 0.53× | 3,840 / 0 | Yes |
| 4 | 21.700 ms | 10.700 ms | 2.03× | 61,440 / 0 | Yes |
| 5 | 753.300 ms | 59.300 ms | 12.70× | 983,028 / 12 | Yes |
| 6 | 13.648 s | 699.500 ms | 19.51× | 15,717,403 / 11,237 | Yes |

All six GPU result totals, winner counts, and first winning programs match the
native/CPU baseline. GPU dispatch overhead makes the GPU path slower for the
smallest spaces; the length-six exhaustive search is about 19.5× faster on this
machine. These are local browser measurements, not a cross-device performance
claim.

Repeat with `npm run benchmark:gpu` from `web/browser`. Keep the CPU and GPU
records separate and rerun multiple times when comparing later changes.
