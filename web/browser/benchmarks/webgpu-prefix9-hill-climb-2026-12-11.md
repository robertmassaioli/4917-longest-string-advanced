# WebGPU seven-plus-nine candidate-range speed campaign — 2026-12-11

## Objective and controls

- **Target:** at least 100,000,000 length-16 candidate programs per second for a real assigned range: a fixed seven-nibble prefix and a contiguous nine-nibble suffix interval.
- **Primary score:** `gpu.medianEndToEndCandidatesPerSecond` from `benchmark-assigned-length16.js`. It includes worker startup, shader compilation, GPU initialization, the full range solve, and the worker result reaching the browser page. The in-worker search rate is diagnostic only.
- **Fixed evaluator:** `npm run benchmark:gpu:length16 -- --prefix=deadbee --count=100000000 --repeats=1 --intensity=high`. A run is capped at 30 seconds. Candidate comparisons use the same 100M interval and high intensity. The benchmark compacts the returned winner IDs only after the worker result reaches the page, avoiding an extra multi-million-entry Playwright/DevTools transfer. It still measures the full worker result production and delivery. GPU trials run serially because the host has one physical GPU.
- **Correctness guardrails:** preserve exact candidate outcomes, winners by effective length, 64-bit ID handling, cancellation, and progress. Run relevant unit tests and dedicated WebGPU Playwright correctness tests after each candidate. Implementation agents must not run GPU tests or benchmarks; the orchestrator serializes them.
- **Budget/stop rule:** up to 3 rounds, at most 3 candidates per round; stop after 2 rounds without a meaningful improvement or earlier if the target is met. A candidate must pass correctness checks before acceptance.
- **Landing target:** campaign branch `codex/webgpu-prefix9-hill-climb-2026-12-11`, based on `codex/webgpu-heartbeat-perf-2026-12-11` at `2942a2c336660e94422bf1e9f733123efd3d0261`. No merge or push is authorized.

## Baseline

- **Commit:** `2942a2c336660e94422bf1e9f733123efd3d0261` (benchmark harness stabilization at campaign commit `75e3437`).
- **Host/device:** Apple M4 Pro, 20 GPU cores, Metal 3; Chromium WebGPU via `--use-angle=metal`; Node 26.14.0.
- **Command:** fixed evaluator above.
- **Result:** 100,000,000 candidates in 24.0114 seconds end-to-end = **4,164,688 candidates/s**. In-worker rate was 4,373,477/s. High-intensity GPU handled 99,471,372 candidates; 528,628 candidates continued through WASM. Result contained 3,906,252 winner IDs.
- **Correctness:** length-16 assigned-unit WebGPU Playwright test passed (1 test); assigned-unit backend Node tests passed (4 tests).
- A 50M run before the benchmark harness stopped sending the full winner list through the DevTools protocol lost its page context. After compacting only the benchmark's returned telemetry, 50M completed in 11.7997 seconds. The fixed 100M run also completed within 30 seconds. No candidate implementation is credited for this harness stability change.

## Sol idea board

The read-only Sol review ranked the main opportunities as:

1. **GPU reduction and sparse fallback/winner compaction.** Replace 12 bytes per candidate readback plus per-candidate JS aggregation with GPU-side outcome counts and per-effective-length best scores; transfer candidate IDs only for unresolved cases and final winners. Highest potential. Risks include tied winners, 64-bit IDs, compaction overflow, and 16 effective-length buckets.
2. **Compact the result record.** Pack status and bounded score into fewer words and reduce per-candidate stores/readback. Lower-risk first step; verify score bounds and fallback status encoding.
3. **Avoid BigInt in the hot host loop.** Increment IDs as two u32 words or safe JS numbers and allocate strings/BigInts only for fallbacks and winning IDs. Validate carry boundaries and final 2^64 endpoint.
4. **Construct initial memory directly from ID words and exploit the fixed prefix.** Potentially reduce shader decoding, but self-modifying programs and control flow make prefix specialization risky.
5. **Increase batch size/pipeline batches.** Could reduce map/readback and dispatch overhead, subject to GPU buffer limits and progress/cancel latency.
6. **Reduce fallback cost / tune budget.** Profile fallback-heavy prefixes and avoid serial exact continuation where possible.
7. **Change lane schedule to group similar suffix nibbles.** May reduce SIMD branch divergence; requires a careful logical-ID remap.
8. **Prefix-specialized shader fast paths.** Potentially large gains, but high proof and testing burden.

Round 1 will compare candidates 1–3 independently from the same baseline. Only one candidate will use the GPU at a time, for its benchmark and GPU correctness run.

## Candidate log

| Candidate | Branch / commit | Hypothesis | Trial | Correctness | Score | Verdict |
|---|---|---|---|---|---|---|
| Baseline | `codex/webgpu-prefix9-hill-climb-2026-12-11` / `75e3437` | Per-candidate readback plus JS aggregation limits completed range rate | fixed 100M; 24.0114s | passed (1 GPU E2E, 4 backend unit tests) | 4.165M/s end-to-end | baseline |
| R1-C1 GPU summary | `codex/webgpu-prefix9-r1-gpu-summary` / `28b4e66` (+ uncommitted static-asset fix) | GPU-side reductions and sparse result compaction reduce readback/JS work | 100M high-intensity sample exceeded the benchmark's 30s limit | targeted assigned-range GPU E2E passed; 29 unit tests passed; full app suite 62 passed / 2 failed in unrelated device-speed and volunteer UI expectations | no score; timed out | rejected: summary and compaction each use a single invocation that scans the full batch |
| R1-C2 packed result | `codex/webgpu-prefix9-r1-packed-result` / `c26a369` | Compress per-candidate status/score output | fixed 100M; 23.969s | targeted GPU E2E passed; 8 result/backend unit tests passed | 4.172M/s end-to-end | rejected: +0.18% versus baseline, within noise |
| R1-C3 host ID loop | `codex/webgpu-prefix9-r1-host-id-loop` / `84f2fa6` | Remove BigInt/string work from every host-side candidate record | fixed 100M; 21.6025s | targeted GPU E2E passed; 26 pure unit tests passed | **4.629M/s end-to-end**, +11.2% versus baseline | keep as current best candidate; still 21.6x below target |
| R2-C1 tiled parallel summary | `codex/webgpu-prefix9-r2-tiled-summary-2026-12-11` / `111638a` | Parallel per-tile outcome counts and score maxima, then hierarchical reduction and ordered sparse compaction; 1,048,576-candidate batches | fixed 100M; 20.294s | assigned-unit CPU/GPU differential and length-16 wide-ID tests passed; pure reduction tests 3/3 passed; deterministic fallback-heartbeat test and length-1-through-4 native-golden test now pass | **4.928M/s end-to-end**, 5.193M/s in-worker; +6.4% versus R1-C3 | new best; about 20.3x below target |
| R2-C2 direct storage + packed init | `codex/webgpu-prefix9-r2-direct-storage-2026-12-11` / `b9d2608` + `44736fd` | Plain unique-slot stores, direct packed memory initialization, shared-prefix runnable-op fast path | fixed 100M; 24.0585s | 2 assigned-unit GPU differential tests passed after correcting the all-pruned fixture assertion | 4.157M/s end-to-end; 4.354M/s in-worker | rejected: 10.2% slower than R1-C3 best; fixed benchmark prefix contains a runnable op, so prefix pruning did not help this sample |
| R2-C3 batch-size sweep | `codex/webgpu-prefix9-r2-batch-size-2026-12-11` / `a7e65de` + `ab4744e` | Expose bounded batch size, clamp to device limits, compare 64K/256K/1M | fixed 100M per size; 24.0816s / 23.2442s / 22.8733s | tagged E2E parity passed for 64K/256K/1M plus partial final batch; controller tests 34/34 passed | 4.153M/s / 4.302M/s / 4.372M/s | 1M is 5.0% faster than 64K but does not beat R2-C1; 64K first trial timed out because this baseline branch lacked the winner-transfer benchmark fix, then all three sizes completed after that fix |
| R3-C WASM batch reducer | `codex/webgpu-prefix9-r3-wasm-reducer-2026-12-11` / `78e8f80` + regression test commits | One packed GPU result per candidate; C/WASM batch reduction yields outcome counts, per-length maxima, and sparse offsets | fixed 100M; 21.1059s | all 5 WebGPU Playwright tests passed; C reducer contract, JS ABI/cancellation/ID/order tests passed; native and Emscripten builds and WASM smoke check passed | 4.738M/s end-to-end; 4.994M/s search path; fallback 528,628; 3,906,252 winners | rejected: 4.0% slower than R2-C1; 20.02s of 21.11s is in worker search/reduction, so JS object reduction was not the dominant bottleneck |

### Round 1 interpretation

The first parallel-summary implementation moved an O(N) scan into `workgroup_size(1)` summary/compaction shaders, making the GPU do serial work and exceed 30 seconds. Packing the existing per-candidate output reduced neither dispatch nor JavaScript aggregation enough to matter. Avoiding per-candidate BigInt/string allocation produced a repeatable 11.2% gain, but the measured 4.63M/s remains far from 100M/s. Sol's next recommendation is genuinely parallel tiled reductions and ordered sparse compaction, which is the R2-C1 direction.

The R1-C1 full application test run had two failures unrelated to the candidate worker path: the device-speed page expected `Fastest measured:` without a speed result, and a volunteer UI fixture expected the WebGPU label but got its mocked WASM speed text. The targeted assigned-range GPU correctness test passed. These UI suite failures remain recorded rather than being attributed to the candidate.

## Candidate reports

Detailed round notes and exact results will be added here as each candidate is implemented and evaluated.

### Round 2 interim results

R2-C1's first GPU differential exposed a host accounting bug: the tile summary already counted all halted candidates, then compacted winners incremented the halted count a second time. The implementation split winner-bucket updates from outcome accounting. Both targeted assigned-range GPU tests then passed, and the 100M benchmark completed in 20.294s (4.928M/s), a 6.4% gain versus the previous best. It also raised the default batch from 65,536 to 1,048,576; those changes are bundled in this candidate, so an independent batch-size candidate will measure that variable separately.

R2-C2's shader was correct on the assigned-unit WebGPU checks. The first run found a test assertion that contradicted its all-statically-pruned fixture; the fixture now expects zero dynamically evaluated candidates, while still comparing the entire result against exact WASM. The fixed 100M benchmark completed in 24.0585s, slower than both baseline and R1-C3. The direct-store/prefix optimization is therefore rejected for the campaign's fixed real-range sample.

R2-C3 isolates the batch-size effect. Increasing from 65,536 to 262,144 improved the fixed run by about 3.5%; 1,048,576 improved it by about 5.0% (22.8733s, 4.372M/s). Larger batches therefore help, but they do not explain the full R2-C1 improvement: its tiled reduction/compaction still matters. The benchmark CLI now accepts `--batch-size` and reports the device-clamped effective value. The candidate's first runs without the browser-side winner-count compaction exceeded the 30s safety cap; after porting the harness fix, the fixed 100M measurements completed below 25s.

The fallback-progress test now uses a deterministic length-16 looping program and verifies partial progress while exact WASM fallback is active; its 16,384 candidates correctly classify as cycled. The length-1-through-4 goldens now compare full search-space sizes (16, 256, 4,096, and 65,536), while visited and zero-leading skipped candidates remain separately accounted. A stale cross-length tie assertion was corrected, and a distinct same-length tie interval was added. All five WebGPU Playwright tests now pass together under the repository-wide GPU lock.

### Round 3

R3-C replaced per-candidate JavaScript reduction with a packed GPU result buffer and a C/WASM batch reducer. It passed all five WebGPU Playwright tests and the reducer contract/ABI tests, including 64-bit carry, the exclusive 2^64 endpoint, count conservation, fallback, and interleaved winner ordering. Its 100M run completed in 21.1059s (4.738M/s), versus R2-C1's 20.294s (4.928M/s). The GPU search/reduction path alone consumed 20.0238s, so this design did not improve the end-to-end bottleneck. It is rejected for performance, while its comprehensive reducer tests remain valuable. The remaining R3 experiment targets per-candidate GPU instruction execution and branch divergence.

### Final R3 result: useful-winner filtering

The decisive change applies the requested result policy consistently: for a candidate whose **effective program length is at least 7**, output scores of 15 characters or less are omitted from winner records. Candidate classifications and aggregate halted/cycled/pruned counts remain exhaustive. The filter runs before GPU winner compaction and again at the shared CPU/fallback winner-recording boundary, so exact fallback cannot reintroduce discarded rows.

The same-contiguous-interval comparison used prefix `deadbee`, start ID `16045690916672897024`, count 100,000,000, high intensity, and a 256-instruction GPU first pass:

| Runner | End-to-end rate | Search rate / native time | Results |
|---|---:|---:|---|
| WebGPU 7/9 | 116.14M candidates/s (0.861s) | 133.53M/s | 24,657,685 halted, 75,342,315 cycled, 0 exact fallbacks, 2 retained winners |
| C++/Metal 7/9 | 289.37M candidates/s (0.345578s) | Same elapsed interval | 24,657,685 halted, 75,342,315 cycled, 528,628 exact CPU fallbacks, 2 winners |

The native result is about 2.5× faster end to end on this host and exact interval. Metal’s default generalized length-8 benchmark is not comparable to this assigned length-16 range, so it is not used for the ratio. The GPU run was repeated after adding the filter; the one-repeat end-to-end result varied from the earlier three-repeat median, but remained above the 100M/s target.

Three prefix fixtures guard against unusually easy or pathological early prefixes. For 7/9 contiguous 100M intervals, the post-filter measurements were: `deadbee` 134.95M/s median end to end across three repeats (a fresh single run was 116.14M/s); `8888888` 588.24M/s; and `7777777` 581.40M/s. The latter two were one-repeat samples. `8888888` halted all 100M candidates and retained no winners; `7777777` halted 71,243,298, statically pruned 28,756,702, and retained no winners. This also resolved the earlier all-winner browser crash: the 100M `8888888` run now completes.

The 8/8 experiment reused one loaded page and one sequential worker session for 16 assignments per prefix, with 100M candidates divided evenly (6.25M per assignment):

| Prefix | 8/8 end-to-end rate | Search rate | Outcome notes |
|---|---:|---:|---|
| `deadbee` | 109.27M/s | 119.40M/s | 375 exact fallbacks; 25,875,932 halted / 74,124,068 cycled; 93 retained winners |
| `8888888` | 435.54M/s | 659.20M/s | 100M halted; zero retained winners |
| `7777777` | 431.59M/s | 626.57M/s | 63,167,406 halted / 8,075,892 cycled / 28,756,702 pruned; zero retained winners |

The 8/8 sample spreads those 100M candidates over the first 6.25M suffix IDs in each of the 16 extended-prefix partitions. The 7/9 sample is one contiguous 100M interval at the beginning of the seven-prefix range, so the candidate mix differs; treat this as a throughput/partition-overhead comparison, not an exact same-ID A/B. Even across 16 sequential assignments, all three 8/8 samples exceeded 100M/s end to end. The difficult `deadbee` sample is only modestly faster in 7/9 than its 8/8 distributed sample; the other two prefixes benefit strongly from sampling all 16 nibble partitions rather than only the first contiguous segment.

The CPU backend received a separate responsiveness improvement: progress messages are throttled to 200ms, while cancellation yields occur every 128 candidates or 100ms. In the same assigned-range CPU harness, 4,000-candidate, three-repeat samples measured 23.7K/s (`deadbee`), 24.1K/s (`8888888`), and 25.0K/s (`7777777`). These are actual assigned-worker rates, including per-candidate WASM execution and cooperative scheduling; they should not be compared with the raw device calibration test.

**Target status:** achieved. The 100M/s end-to-end target passed for each 7/9 fixture, including the difficult `deadbee` prefix, and for each sampled 8/8 fixture. No further performance candidates are warranted in this three-round campaign.

**Verification:** all 5 WebGPU Playwright tests pass, including length-16 GPU/WASM parity, wide IDs, unresolved-candidate fallback progress, and native C goldens. The Node suite passes 39/39. A broader `npm test` run finished with 60 Playwright tests passing and 4 failing: two pre-existing UI speed/preflight expectations (missing “Fastest measured” in one path; a fixture expected WebGPU but received WASM CPU), the length-1 exhaustive golden expected a search-space count of 16 while the service reports 15 visited IDs plus one skipped zero-leading ID, and a pause/resume lease-count assertion observed five requests rather than four. The GPU-specific suite passed after the new CPU helper was added to both build output and the local service static-asset allowlist; before that fix, the worker failed on a 404 for the helper module.

Implementation commits on the R3 candidate branch: `63f3614` (bounded second pass), `7a5c46d` (fallback/golden stabilization), `bc1cb21` (fallback yielding), `d3f25ec` (CPU/GPU benchmark mode), `2f3babc` (short-output winner filter), `664acc8` (batched CPU progress), and `dfd5d13` (serve the new helper asset). The bounded Metal range/8/8 harness is on `codex/metal-range-comparison-harness-browser-base`; this campaign report does not merge it into the implementation branch.

### Exhaustive follow-up: complete 8-nibble suffix for `88888888`

The earlier 100M-candidate 8/8 all-8 result covered only the first 6.25M suffix IDs in each of 16 added-nibble partitions. It was not representative of the full 8-nibble suffix space. I reran the `88888888` assigned prefix over the entire `2^32` suffix domain, from start ID `9838263503687778304` up to exclusive end ID `9838263507982745600` (4,294,967,296 candidates, 100% coverage).

A verification rerun took **1,064.76 seconds (17m 45s), or 4.03M candidates/s end to end**. That is about 109 times slower than the earlier 435.54M/s sample. It produced 1,768,314,453 halted and 2,526,652,843 cycled outcomes. Exact WASM fallback handled 4,773,559 candidates and consumed 599.11 seconds; GPU first/second pass instrumentation reported 28.11/32.75 seconds. The rerun reproduced the earlier outcome counts and all per-length winner scores. The full-range result retained 23 winners across effective lengths 10–16, with best scores 64, 128, 144, 279, 624, 866, and 1,750 respectively. Thus the previous zero-winner result was solely due to the sampled suffix intervals.

The illustrative all-8 loop candidate with suffix `8F3F8000` was inside this exhaustive interval. Its 36-character output is eligible under the `>15` rule, but it is not a retained length-13 winner because the full run found a length-13 best score of 279. Eligibility above the threshold does not by itself make a candidate a winner; winners are the maximum-score candidates for each effective length.

This follow-up does not meet the 100M/s target for the complete all-8 8-nibble range. The earlier target result remains valid only for the measured 100M contiguous 7/9 range; the 100M 8/8 samples should not be extrapolated to complete ranges. The multi-minute exact-fallback cost also makes full-range throughput a separate optimization target.


The **23 exact winner records** are saved in [`results/full-8-nibble-suffix-88888888-2026-12-11.json`](results/full-8-nibble-suffix-88888888-2026-12-11.json). Each record includes the decimal candidate ID, full 16-nibble program, effective length, and output character count, along with the range definition and benchmark telemetry.

The worker uses two bounded GPU attempts to keep long or pathological candidates from monopolizing GPU dispatches: the high-intensity first pass stops unresolved programs at 256 instructions, then the second pass re-evaluates those candidates from their initial state with a 4,096-instruction budget. Any still unresolved candidate is evaluated by the exact WASM machine, which continues until it halts or cycle detection proves a loop. The fallback is required for exact classification and complete winner accounting; a GPU budget cutoff alone cannot distinguish a long-running program from a true cycle. In this full range, 4,773,559 of 4,294,967,296 candidates (0.111%) needed that exact continuation.


An instrumented repeat of the same exhaustive range established the exact fallback outcome split: **4,773,559 cycles detected, 0 halted, 0 errors**. The worker’s full outcome totals matched the original exhaustive run. This confirms every candidate left unresolved after the 4,096-instruction WebGPU retry was a long-running loop, not a long-but-halting program. Details are in the `fallbackOutcomeVerification` field of the winner JSON artifact.
