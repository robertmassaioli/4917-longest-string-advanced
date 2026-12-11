# WebGPU 7/9 performance hill climb — 2026-12-12

## Campaign definition

- **Baseline commit:** `a34d29d` (`codex/continue-webgpu-floyd`), exact WebGPU Floyd cycle detection, no WASM completion.
- **Target:** improve length-16 assigned WebGPU search throughput by **10×** over baseline, aiming for at least **1.11B candidates/s** on the full `DEADBEE` seven-nibble prefix range. Preserve exact outcomes/winners and zero CPU/WASM fallback.
- **Primary evaluator:** `npm run benchmark:gpu:length16 -- --prefix=deadbee --count=100000000 --repeats=3 --batch-size=1048576 --timeout-ms=120000`, serialized using the repository GPU lock. Score on median `medianSearchCandidatesPerSecond`; report spread and end-to-end rate too. A candidate must pass GPU correctness before it can be scored as valid.
- **Full-range confirmation:** after selecting the best valid candidate, run `npm run benchmark:gpu:length16 -- --prefix=deadbee --count=68719476736 --repeats=1 --batch-size=1048576 --timeout-ms=1800000 --progress-interval-ms=10000`, compare exact totals and winners with baseline, and record heartbeats/fallbacks.
- **Baseline measurements:** prior exhaustive 7/9 run: 68,719,476,736 candidates in 619.5098 s (110.925568M/s end-to-end; 110.934468M/s search). Fixed 100M evaluator, 3 repeats: median search **114.246544M/s** (range **111.247080–119.260584M/s**); median end-to-end **0.9120 s** (range **0.8512–0.9138 s**); zero fallbacks. Baseline outcomes were 24,657,685 halted and 75,342,315 cycled, with two reported winners, best score 178.
- **Guardrails:** exact terminal classification; no candidate loss or duplication; preserve output scores and effective length; zero fallback; keep cancellation and progress functional; pass `npm run test:gpu` and relevant unit tests; no browser/device loss or benchmark timeout. All GPU use (including tests) must run through the repo-wide GPU lock.
- **Budget/stop:** up to three rounds and three candidates per round; stop after two consecutive rounds without meaningful accepted improvements, or if the 10× target is achieved. Record failed and rejected candidates. Candidate GPU benchmarks run serially even if implementation work is parallel.
- **Landing:** campaign branch only; no merge or push requested.

## Idea board

| Candidate | Change | Why it could be faster | Main cost or risk | Success signal |
|---|---|---|---|---|
| R1-C1 exact Brent | Replace Floyd's two extra state transitions per detection round with exact Brent checkpoint detection and one output counter. | Fewer interpreter transitions per candidate, particularly cycle-heavy prefixes. | Careful proof/fixtures needed for exact cycle and output behavior; per-candidate loops may still diverge. | GPU parity passes; >=10% repeatable rate gain with zero fallback. |
| R1-C2 interpreter hot path | Pack registers/PC; initialize memory using packed nibble extraction; read operands lazily for opcodes that need them. | Reduce fixed setup, memory reads, state register pressure, and opcode work. | WGSL compiler may increase register pressure or select expensive operations; easy to introduce semantic differences. | GPU parity passes; >=10% repeatable rate gain with zero fallback. |
| R1-C3 GPU straggler compaction | Process short trajectories first, compact unresolved complete machine states on GPU, and continue dense active work to exact termination. | Reduce SIMT lane waste when per-candidate execution lengths vary. | More kernels, buffers, and merge logic; complexity and compaction overhead may exceed saved lanes. | Exact totals/winners, no fallback, and a repeatable rate gain. |

## Round log

### Baseline

- GPU-exclusive lock was acquired and released by the existing runner for each benchmark.
- Fresh-worktree setup initially lacked WASM artifacts; after installing browser/local/shared dependencies and building WASM, the fixed evaluator completed successfully.
- The previous campaign's exhaustive seven/nine benchmark is the reference exact outcome/winner set. Repeated evaluator's aggregate outcomes/winners matched the stored 100M sample artifact.
- The repeated baseline output is stored in `results/baseline-7-prefix-deadbee-100m-floyd-gpu-only-2026-12-12.json`.

Candidates are pending implementation and isolated measurement. No candidate is accepted until its correctness checks pass.
