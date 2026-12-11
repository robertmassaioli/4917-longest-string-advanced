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
| R1-C1 GPU summary | `codex/webgpu-prefix9-r1-gpu-summary` / pending | GPU-side reductions and sparse result compaction reduce readback/JS work | pending | pending | pending | pending |
| R1-C2 packed result | `codex/webgpu-prefix9-r1-packed-result` / pending | Compress per-candidate status/score output | pending | pending | pending | pending |
| R1-C3 host ID loop | `codex/webgpu-prefix9-r1-host-id-loop` / pending | Remove BigInt/string work from every host-side candidate record | pending | pending | pending | pending |

## Candidate reports

Detailed round notes and exact results will be added here as each candidate is implemented and evaluated.
