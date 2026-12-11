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

Pending implementation and serialized GPU evaluation.
