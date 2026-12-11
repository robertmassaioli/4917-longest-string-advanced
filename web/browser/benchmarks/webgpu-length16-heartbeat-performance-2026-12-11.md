# WebGPU length-16 heartbeat performance — 2026-12-11

## Goal and evaluator

Restore length-16 assigned-range throughput after adding timed progress, keep
pause/stop responsive, and verify ten-second progress updates. The evaluator is
`npm run benchmark:gpu:length16`; each assignment is 16 nibbles long, starts
at a seven-nibble prefix boundary, and searches a contiguous portion of that
prefix's remaining nine-nibble (`2^36`) suffix interval. GPU results are checked
against the exact CPU evaluator over the same initial interval.

The 65,536-candidate benchmark is a short throughput sample, not a complete
search of all `2^36` suffixes. The long run below samples 0.061% of that suffix
space and crosses the ten-second progress interval.

## Baseline

Baseline commit: `47307a6` (`codex/webgpu-length16` before optimization).

The previous benchmark used prefix `8000000`, 65,536 candidates, and high
intensity. Before progress support it reported 0.0394 seconds end to end
(1,663,350 candidates/s). After adding progress and a yield every 256
candidates, the same command reported 1.1769 seconds (55,685 candidates/s).
The benchmark did not expose the worker's search-only timer, so the earlier
number mixed task-yield cost with initialization and search.

## Changes and experiments

- Replace a fixed event-loop yield every 256 candidates with a 50 ms time
  budget. This keeps pause/stop handling responsive without scheduling hundreds
  of zero-delay tasks for each GPU batch.
- Process the mapped GPU readback view directly and unmap it after processing,
  avoiding a per-batch full copy.
- Increment candidate IDs and completed counts in batches, and only construct
  64-bit output scores for halted candidates that need them.
- Throttle progress to ten-second updates, plus one final update. The worker
  still yields to control messages on the independent 50 ms budget.
- Increase the length-16 GPU batch size. Three repeated eight-million-candidate
  runs on prefix `deadbee`, intensity `high`, compared:

| Batch size | Median search rate | Observed range |
|---:|---:|---:|
| 8,192 | 2,384,889 candidates/s | 2,378,600–2,402,030 |
| 32,768 | 2,632,298 candidates/s | 2,605,886–2,652,189 |
| 65,536 | **2,696,868 candidates/s** | 2,691,849–2,697,041 |

The 65,536 batch is the accepted setting. It improved the median by 13.1% over
8,192 and 2.5% over 32,768 on this workload.

## Final measurements

Repeated 65,536-candidate parity run on prefix `8000000`, high intensity,
10-second progress interval:

- Median end-to-end time: **0.0343 s** (range 0.0334–0.0483 s), or
  **1,910,671 candidates/s**.
- Median search time: **0.0145 s**, or **4,519,724 candidates/s**.
- CPU reference: 65,536 candidates in 38.05 s; exact result summaries matched.
- This is 34 times faster than the 1.1769-second post-heartbeat run, and
  15% faster end to end than the pre-heartbeat 0.0394-second measurement.
- This prefix makes every sample a tied winner. A large sample on this prefix
  grows the returned winner list with the sample size, so it is unsuitable for
  long-range timing and can exhaust browser memory.

Long mixed-outcome run on prefix `deadbee`, high intensity, batch size 65,536,
10-second progress interval:

- **41,943,040 candidates** in 13.61 s of search, or **3,080,989 candidates/s**.
- The interval is inside the seven-nibble prefix's nine-nibble suffix range;
  it samples 0.061% of that suffix space.
- One timed heartbeat arrived before completion; the final progress report
  followed it.
- 41,711,465 candidates resolved directly on GPU and 231,575 used exact WASM
  fallback. The outcome totals account for all 41,943,040 candidates.
- The first 8,192 candidates matched the exact CPU result summary.

## Allocator eligibility correction

The benchmark builds assignments directly and does not call the server
allocator. The `8000000` sample therefore measured a GPU input that the server
would still have leased before this correction. The local allocator now
applies a Lean-proved certificate for this prefix: `[8,0,0]` prints one
character and halts for every suffix value, while the known `[8,F,0]`
candidate scores two. The full `8000000` nine-nibble range is now skipped
server-side, and the regression test verifies that the next lease starts at
prefix `8000001`. Use `deadbee` for performance measurements representative of
currently dispatchable ranges; keep `8000000` only as a synthetic kernel
stress case.

## Guardrails and verification

- `npm run test:gpu -- --grep="assigned-unit WebGPU searches length-16|length-16 range sends timed progress"` — **2 passed**.
- The long-range benchmark itself asserts that a run exceeding its configured
  progress interval emits a heartbeat.
- The benchmark asserts complete candidate accounting and CPU/GPU parity on
  the shared interval.

## Outcome

The target is met: the previously reported 55.7k candidates/s regression is
fixed, the same short assignment now measures 1.91M candidates/s end to end,
and a mixed 7+9 sample sustains 3.08M candidates/s while delivering a ten-
second progress heartbeat. Search-only timing is now shown separately from
worker, WASM, and shader initialization costs.

Campaign branch: `codex/webgpu-heartbeat-perf-2026-12-11`.
