# WebGPU seven-plus-nine candidate-range speed campaign — 2026-12-11

## Objective and controls

- **Target:** at least 100,000,000 length-16 candidate programs per second for a real assigned range: a fixed seven-nibble prefix and a contiguous nine-nibble suffix interval.
- **Primary score:** `gpu.medianEndToEndCandidatesPerSecond` from `benchmark-assigned-length16.js`. This includes worker startup, shader compilation, GPU initialization, the full range solve, and result completion. The same workload also reports the in-worker search rate; it is diagnostic only.
- **Evaluator:** `npm run benchmark:gpu:length16 -- --prefix=deadbee --count=<fixed sample> --repeats=1 --intensity=high`. Count will be selected so a full trial stays below 30 seconds; all candidates in a round use the same count and command. GPU trials run serially because there is one physical GPU.
- **Correctness guardrails:** run the dedicated WebGPU Playwright correctness tests and relevant evaluator/unit tests after each accepted implementation; preserve exact candidate outcomes, winners by effective length, safe cancellation, and progress reporting. No candidate may change the benchmark scoring implementation to improve its score.
- **Budget/stop rule:** up to 3 rounds, at most 3 candidates per round, stop after 2 rounds without a meaningful improvement, or earlier if the 100M/s target is met. Each implementation candidate must be reviewed and benchmarked sequentially.
- **Landing target:** campaign branch `codex/webgpu-prefix9-hill-climb-2026-12-11`, based on `codex/webgpu-heartbeat-perf-2026-12-11` at `2942a2c336660e94422bf1e9f733123efd3d0261`. No merge or push is authorized.

## Baseline

- **Commit:** `2942a2c336660e94422bf1e9f733123efd3d0261`
- **Host/device:** pending capture with the baseline trial.
- **Command and score:** pending.
- The previous 65,536-candidate smoke run measured 3,467,513 end-to-end candidates/s and 12,136,296 in-worker candidates/s. It is too short to serve as the campaign baseline.

## Idea board

Candidates will be selected after the Sol review. Initial code inspection points to per-candidate 12-byte GPU readback plus JavaScript candidate reconstruction and winner bookkeeping as likely costs. Do not benchmark concurrently.

## Candidate log

| Candidate | Branch / commit | Hypothesis | Trial | Correctness | Score | Verdict |
|---|---|---|---|---|---|---|
| Baseline | `codex/webgpu-prefix9-hill-climb-2026-12-11` / pending | Current per-candidate readback and CPU-side aggregation | pending | pending | pending | pending |
