# WebGPU profiling-led optimization — 2026-12-14

## Campaign definition

- **Baseline commit:** `187f2ad` (`codex/continue-gpu-performance`), exact WebGPU Floyd detection, lane-mapped full batches, conservative winner-compaction skip, zero WASM fallback.
- **Target:** improve the median search throughput of the hard `deadbee` assigned 7/9 workload by at least **10%** over the clean baseline: 100,000,000 contiguous candidates, high intensity, 1,048,576-candidate batches. The baseline is **271.223M candidates/s** search and **262.812M/s** end to end, each median of five.
- **Evaluator:** `npm run benchmark:gpu:length16 -- --prefix=deadbee --count=100000000 --repeats=5 --intensity=high`; use the repository GPU lock and keep the exact interval fixed. A final winner must also complete the full 68,719,476,736-candidate suffix with exact outcome and winner parity.
- **Guardrails:** exact candidate accounting and stable IDs; exact halted/cycled/pruned/error totals; identical winner IDs/scores; zero exact-WASM fallback for this GPU-only path; no changes to the benchmark's measured interval or score; ordinary runs must not pay profiling overhead; keep cancellation/heartbeats safe.
- **Budget and stop rule:** up to three optimization rounds and three independent candidates per round. Require a repeatable 10% improvement before accepting a candidate; stop after two consecutive rounds without an accepted improvement, earlier if the target is met or correctness fails.
- **Profiling phase:** use three complementary methods before choosing the first optimization candidate: (1) stratified `timestamp-query` samples across the complete suffix, (2) sampled candidate Floyd-round distributions and modeled active-lane work, and (3) one bounded Xcode Metal System Trace attempt on Chromium's GPU process. Diagnostic runs do not count as performance scores.
- **Landing:** campaign branch only. Do not merge into `main` or push.

## Baseline

- **Host:** macOS / Darwin, Node `v26.14.0`, Chromium benchmark via Playwright and the local WebGPU adapter.
- **Command:** `npm run benchmark:gpu:length16 -- --prefix=deadbee --count=100000000 --repeats=5 --intensity=high`.
- **Score:** median search **271.223M/s** (range **262.674–275.710M/s**); median end-to-end **262.812M/s** (range **252.589–266.880M/s**, from 0.3747–0.3959 seconds). Search phase median was 368.7 ms; summary merge 6.9 ms; winner compaction 8.3 ms; exact WASM fallback 0.
- **Correctness:** `npm run test:gpu` passed **6/6**. Outcomes were 24,657,685 halted and 75,342,315 cycled; zero pruned, errors, or fallbacks; two length-16 winners with best score 178.
- **Prior evidence:** a 100M trace showed a ~0.65 correlation between GPU batch duration and per-tile P95 maximum Floyd rounds, but the counter was coupled to full tracing and added substantial timing overhead. The exhaustive accepted 7/9 implementation measured 241.289M/s end to end. See [`webgpu-10x-hill-climb-2026-12-12.md`](webgpu-10x-hill-climb-2026-12-12.md).

## Profiling hypotheses

| Method | Question answered | Main cost / limitation | Success signal |
|---|---|---|---|
| Stratified GPU timestamp sampling | Do slow GPU passes recur throughout the 7/9 suffix, and how much time is search versus compaction? | Timestamp queries perturb timing; sparse sampling must be deterministic and include prefix/middle/tail coverage. | Stable pass-time and range-stratum distributions, with ordinary search unchanged when profiling is off. |
| Sampled per-candidate Floyd rounds | Is time lost to a sparse set of long-running lanes, or is most work dense across each group? | Instrumentation changes shader work; round counts are a work proxy, not GPU occupancy. | Outcome-specific round histograms, survivor curves, and block-width work estimates support or reject a lane scheduling/straggler hypothesis. |
| Xcode Metal System Trace / GPU counters | Is Chromium's GPU process continuously busy, queue-starved, or limited by execution/memory? | WebGPU labels/process attribution may not be exposed; capture may require a bounded manual/CLI workflow. | Capture is tied to the Chromium GPU process and reports relevant GPU activity; otherwise document the limitation and do not infer shader counters. |

## Profiling implementation and results

- **Implementation commit:** `51d4dea` (`Add targeted WebGPU profiling modes`). It adds independent CDP trace, timestamp-query, and Floyd-round modes; deterministic sampling budgets; an aligned BigInt suffix offset; compute-pass labels; and separate diagnostic output. The diagnostic run is performed after all requested ordinary repeats and is excluded from throughput medians.
- **Correctness:** `node --test wide-gpu-reduction.test.js` passed **16/16**. The final `npm run test:gpu` passed **8/8**, including full lane-mapped, partial-range, K/K+1 halt and cycle, self-modifying, zero/all-survivor, and resume parity cases. A 1,025-candidate profiler diagnostic confirmed 1,024 valid sampled lanes plus one valid partial-tail lane, with parity against the ordinary result.
- **Ordinary throughput recheck:** 100M candidates, five unprofiled repeats measured **269.179M/s** median search (256.345–270.124M/s) and **260.146M/s** end to end. This is within 0.8% of the clean baseline and shows no material profiling-mode regression.
- **Timestamp sampling:** on four aligned 16M windows at offsets 0, 25%, 50%, and 75% through the 7/9 suffix, all 16 search batches were sampled in each window. Search pass time ranged about **1.57–7.74 ms**. Compaction count and scatter were typically about **0.07–0.15 ms per sampled batch**, and scan about **0.3–0.4 ms**. Search is the dominant GPU phase; compaction is a much smaller GPU cost. The full 100M timestamp diagnostic sampled 32 passes and took 0.414 s, versus 0.390 s implied by its ordinary repeats, about **6% diagnostic overhead** on that run.
- **Floyd-round sampling:** the 100M diagnostic sampled 8 stratified batches, 32 workgroups per batch, **65,536 candidates total**. Weighted across samples, **4.60%** ran more than 8 rounds and **0.84%** exceeded 128 rounds; maximum observed count was **1,792** rounds. The software lane-grouping model estimated active-round utilization of **22.3% at width 32, 16.1% at width 64, and 8.3% across a full 256-lane workgroup**. These are model estimates from sampled work, not device occupancy counters. The diagnostic took 0.443 s versus 0.373 s implied by its ordinary repeats, roughly **19% overhead**; do not use its throughput as a score.
- **Metal capture attempt:** a 30-second `xctrace` Metal System Trace recorded while a 100M Chromium benchmark ran. The trace listed the `chrome-headless-shell` processes, but GPU intervals were not attributable to them, the Metal shader timeline was disabled, and the counter set was null. `gpucapture list` also reported no capturable processes. This host cannot provide Chromium-attributed shader counters through the attempted capture, so no utilization or bandwidth conclusions are drawn from it. The trace bundle is `/tmp/4917-webgpu-metal-trace.trace`.

## Round log

### Profiling phase

Completed. Search execution, especially divergent long-running candidates, is the best next target. Query sampling shows compaction GPU passes are comparatively small. The Metal capture path is unavailable for useful Chromium attribution on this host.

### Optimization round 1 — dispatch-size control

- **Candidate:** reduce batch size from 1,048,576 to 524,288 while holding the `deadbee` 100M interval and all other settings constant.
- **Result:** **124.224M/s** median search and **122.399M/s** end to end, versus the current 269.179M/s and 260.146M/s recheck. Exact outcomes and both winners matched; fallback remained zero. **Rejected** (53.9% lower search throughput). The smaller batches also disable the full-batch lane permutation, so shrinking dispatches loses useful lane mapping while doubling batch count.
- **Round decision:** do not pursue smaller batches. No optimization has been accepted; the 10% target remains open.

### Optimization round 2 — K=16 dense Floyd continuation

- **Candidate commit:** `38c7d73` (`Prototype dense Floyd survivor continuation`). The optional `--straggler-compaction` path runs a 16-round prefix, checkpoints exact tortoise/hare state and output counts, appends survivors, then resumes them in a dense indirect dispatch. It remains disabled for ordinary runs.
- **Correctness:** exact WASM parity passed for halt and cycle at rounds 16 and 17, both hare terminal positions, a self-modifying program, zero survivors, an all-survivor case, partial batches, and a full mapped 1,048,576-candidate batch plus a 257-candidate tail. Candidate outcomes/winners matched baseline GPU exactly with zero fallback. `npm run test:gpu` passed **8/8** after cleanup.
- **Performance:** on the same 100M interval, baseline median search was **270.124M/s** (263.505–273.075M/s) and end-to-end **260.078M/s** (0.3794–0.3974s). K=16 measured **255.558M/s** search (249.066–257.334M/s) and **244.858M/s** end-to-end (0.4060–0.4255s): **5.4% slower** in search and **5.9% slower** end to end. Reject this candidate. Its prefix/continuation and summary work outweighed the saved divergent tail on this GPU.
- **Campaign decision:** two consecutive optimization rounds produced no gain, so stop under the campaign rule. The 10% target is unmet; no performance optimization is accepted.

## Ranked next experiments

Existing candidates already rejected include Brent cycle detection, 64-lane workgroups, an 8-step prologue, representative-lane early halt, bit-based effective-length calculation, smaller dispatches, and global K=16 survivor compaction. The current profiler suggests:

1. **Model workgroup-local lane regrouping.** Use the sampled physical lane rounds to estimate whether survivors can be packed locally without global queue state or an extra readback. Test only if that estimate is favorable, and compare with unprofiled paired runs.
2. **Search for a better static candidate layout offline.** Use the saved lane samples to estimate which bijective mappings place candidates with similar early outcomes together. Benchmark only a small number of mappings; the current mapping remains the control.
3. **Measure host submit/readback costs with Chrome traces.** They are visible beside GPU timestamps, but current evidence makes GPU search divergence the stronger target.

If work resumes, start with the workgroup-local model. The K=16 experiment shows that global survivor compaction costs too much on this device. Keep the current kernel as the control and run only one candidate at a time against the unchanged workload.
