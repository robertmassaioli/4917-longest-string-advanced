# WebGPU exact cycle detection without WASM fallback — 2026-12-12

## Campaign definition

- **Baseline:** `dfd5d13` on `codex/webgpu-prefix9-r3-straggler-kernel-2026-12-11` (merged into this experiment before implementation).
- **Question:** can the length-16 WebGPU search use the C machine's exact Floyd tortoise/hare method and classify every candidate entirely on GPU, without sending unresolved candidates to WASM?
- **Candidate:** replace the bounded WebGPU/Brent attempts for length-16 assigned ranges with exact Floyd cycle detection on GPU. The shader must not report a candidate as terminal until it halts, errors, or Floyd proves a repeated execution state. No unresolved candidates may flow to the WASM completion pool.
- **Evaluator:** repeat the exhaustive `88888888` prefix, full eight-nibble suffix interval `[0, 2^32)`, batch size 1,048,576, high intensity. Compare end-to-end candidates/s to the saved exact baseline: **4.033898M/s** over **4,294,967,296** candidates. The baseline's outcome totals and all 23 exact winner records are in `results/full-8-nibble-suffix-88888888-2026-12-11.json`.
- **Correctness guardrails:** exact outcome totals and winner records must match the baseline; WASM fallback count must be zero; WebGPU differential tests must pass across lengths and wide candidate IDs; cancellation and heartbeat behavior must remain safe. A browser/device loss or 30-minute timeout is a failed candidate, not partial success.
- **GPU isolation:** benchmark and WebGPU tests run only through `scripts/gpu-lock-runner.js`; do not start another GPU workload until the lock is released.
- **Budget:** one implementation candidate and one exhaustive measurement. This is a feasibility experiment, not a production promotion. Stop on a shader/device failure, a 30-minute limit, incorrect outcomes, or completed full range. Do not extend the campaign without reporting the result first.
- **Landing:** this experimental branch only. No merge or push is authorized.

## Hypothesis

The exact fallback found that every unresolved candidate in this all-eight range was a long-running loop. GPU-side tortoise/hare detection could eliminate the 0.11% serial WASM tail and reduce total runtime, but it performs extra state transitions and may expose WebGPU watchdog or divergence limits. The full-range benchmark decides whether removing the CPU tail outweighs those costs.

## Result

### Candidate implementation

- Replaced bounded per-candidate Brent detection with unbounded Floyd tortoise/hare detection over the complete machine state (both memory words, registers, and program counter).
- Tracks output counts along both runners so halts still return the exact output count. Cycles terminate when the two complete states match.
- Removed the length-16 WASM completion path. Any unresolved count now fails the GPU run instead of being evaluated by WASM. GPU-only mode is used for the benchmark.
- Added GPU self-check fixtures for a one-character halt and a fixed-point cycle.
- Updated the length-16 Playwright coverage to require zero fallback, and to check CPU parity for the existing fixtures.
- Extended `benchmark-assigned-length16.js` to support an eight-nibble prefix and an explicit long-run timeout.

### Validation before exhaustive run

- `npm run test:gpu -- --grep='assigned-unit WebGPU searches length-16|length-16 Floyd range'`: **2 passed**.
- `npm run test:gpu`: **5 passed** (full WebGPU project).
- `node --test wide-gpu-reduction.test.js assigned-cpu-progress.test.js`: **13 passed**.
- 16,384 fixed-point cycle sample (`80d20000`, batch 1,024): **1.591M candidates/s** search-path; 16,384 cycles; zero WASM completions. This small-run rate is dominated by per-batch dispatch overhead and is not comparable to the full-range result.

### Exhaustive benchmark

Two exhaustive 8/8 `88888888` runs completed over all **4,294,967,296** candidates, using GPU-only mode and 1,048,576-candidate batches:

| Run | End-to-end | Search | End-to-end rate | Search rate | Fallback candidates |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 | 47.9437 s | 47.8585 s | 89.58M/s | 89.74M/s | 0 |
| 2 | 47.1561 s | 47.1136 s | 91.08M/s | 91.16M/s | 0 |

The saved baseline took **1,064.7583 s** at **4.034M/s** and completed 4,290,193,737 candidates on GPU, with 4,773,559 exact WASM completions. The Floyd runs were **22.21×** and **22.58×** faster end-to-end. They classified all 4,294,967,296 candidates on GPU with no WASM completion.

Exact comparisons against `results/full-8-nibble-suffix-88888888-2026-12-11.json` passed:

- Outcomes matched: 1,768,314,453 halted; 2,526,652,843 cycled; zero pruned; zero errors.
- All **23 winner IDs and best scores** matched exactly across effective lengths 10–16.
- The candidate run’s complete measurements and winner IDs are stored in `results/full-8-nibble-suffix-88888888-floyd-gpu-only-2026-12-12.json`.

### Seven/nine assignment check

The same exact length-16 GPU path also handles the production assignment shape: a seven-nibble prefix followed by a nine-nibble suffix. The Playwright regression uses prefix `80D2000`, checks the interval remains inside that prefix's `2^36` suffix range, verifies progress heartbeats, and confirms there is no WASM completion. The targeted GPU test passed.

A GPU-only 100,000,000-candidate sample for prefix `DEADBEE` completed in **0.8871 s end-to-end** (**112.73M/s**) and **0.87 s search time** (**114.94M/s**), with zero CPU fallback. This is 0.1455% of the full 68,719,476,736-candidate suffix, so it confirms the 7/9 path and its observed throughput but is not an exhaustive suffix run. Results and winner IDs are in `results/sample-7-prefix-deadbee-100m-floyd-gpu-only-2026-12-12.json`.

### Decision

The experiment succeeds: exact Floyd detection removes the long serial WASM tail and improves the tested exhaustive range by more than 22× while preserving outcomes and winners. This remains on the isolated experiment branch; it has not been merged into another worktree.

### Exhaustive seven/nine assignment

The full nine-nibble suffix for prefix `DEADBEE` completed on GPU in **619.5098 s** (**110.93M/s end-to-end**, **110.93M/s search-only**). All **68,719,476,736** candidates were processed with zero CPU fallback, zero pruned candidates, and zero errors. Outcomes were 14,484,670,665 halted and 54,234,806,071 cycled. The run reported three length-16 winners (best score 1,314); their IDs and all timing/progress metrics are stored in `results/full-7-nibble-suffix-deadbee-floyd-gpu-only-2026-12-12.json`. It emitted 61 heartbeat messages during the exhaustive search.
