# Initial browser search performance baseline

Recorded 2026-12-05 for the initial browser range-search implementation.

## Environment

- Hardware: Apple M4 Pro
- Browser: Playwright bundled Chromium, headless
- Runtime: Node.js 26.14.0 and Emscripten 7.0.1
- Search backend: packed aggregate evaluator compiled to WASM and run in a Web Worker
- Benchmark command: `npm run benchmark`

The benchmark searches each full candidate space for lengths 1 through 6. Lengths 1–4 aggregate 50, 50, 20, and 3 repetitions respectively to reduce timer noise. Lengths 5 and 6 each ran once. Reported elapsed time is the sum of the timed search intervals divided by the repetition count; it excludes page startup and WASM module loading.

## Results

| Length | Candidate ID space | Time per full search | IDs visited/s | Candidates evaluated/s | Halted | Cycled | Statically pruned | Best output | Winners | First best program |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|:---|
| 1 | 16 | 0.186 ms | 80,645 | 16,129 | 3 | 0 | 12 | 1 | 1 | `[8]` |
| 2 | 256 | 0.296 ms | 810,811 | 283,784 | 84 | 0 | 156 | 2 | 6 | `[8, 10]` |
| 3 | 4,096 | 1.420 ms | 2,704,225 | 1,276,056 | 1,704 | 108 | 2,028 | 3 | 6 | `[8, 10, 8]` |
| 4 | 65,536 | 21.700 ms | 2,831,336 | 1,616,406 | 33,328 | 1,748 | 26,364 | 32 | 24 | `[3, 8, 10, 15]` |
| 5 | 1,048,576 | 753.300 ms | 1,304,978 | 850,004 | 599,247 | 41,061 | 342,732 | 62 | 72 | `[4, 1, 8, 10, 15]` |
| 6 | 16,777,216 | 13.648 s | 1,152,492 | 826,021 | 10,466,218 | 806,906 | 4,455,516 | 93 | 2 | `[4, 8, 8, 13, 2, 15]` |

The search omits IDs whose first instruction is zero, matching the native CLI's trivial-halt prefix skip. Those omitted counts are 1, 16, 256, 4,096, 65,536, and 1,048,576 by length. “IDs visited/s” counts the remaining range IDs, including statically pruned candidates. “Candidates evaluated/s” counts IDs actually sent through the machine evaluator after pruning programs that contain no output or store instruction. Halted and cycled counts also cover evaluated candidates only.

The best scores, winner counts, and first winning programs matched the native CLI's exhaustive `--no-generalize` search at all six lengths. The full machine-readable measurements, including exact elapsed intervals, are in [chromium-headless-2026-12-05.json](chromium-headless-2026-12-05.json).

## Repeating the baseline

From `web/browser`, build the WASM evaluator as described in the [browser README](../README.md), then run:

```sh
npm run benchmark
```

To benchmark selected lengths only:

```sh
npm run benchmark -- 4 5 6
```

Keep later measurements as separate dated results and compare them with this initial baseline. Performance will vary with hardware, browser version, power state, and background load.
