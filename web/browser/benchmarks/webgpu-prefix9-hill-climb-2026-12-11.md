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
