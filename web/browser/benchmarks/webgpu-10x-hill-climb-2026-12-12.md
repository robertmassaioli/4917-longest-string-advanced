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

## Round 1 results

Candidate runs used the same GPU lock and evaluator, and all correctness runs were serialized. Raw repeated scores are recorded in `results/round1-results-2026-12-12.json`.

| Candidate | Correctness | Search rate | Verdict |
|---|---|---:|---|
| R1-C1 exact Brent (`8dd3592`) | GPU parity and targeted shader tests passed; zero fallback | 93.694M/s median across 3 runs (92.575–93.888M/s), versus baseline 114.247M/s initial median | Rejected: exact Brent's more complex bookkeeping regressed throughput by about 18%. |
| R1-C2 packed interpreter/lazy operands (`df43a5a`) | GPU differential and targeted tests passed; zero fallback | Matched x5 baseline 119.632M/s (116.117–119.804M/s); candidate 119.104M/s (112.360–120.846M/s) | Rejected: no repeatable gain; overlapping ranges show noise-level tie. |
| R1-C3 staged straggler compaction (`5932a62`) | Not implemented; branch clean | Not measured | Incomplete: it needs resumable machine-state buffers, dual Floyd states and output counters, terminal summaries, ping-pong compaction, and host termination/progress integration. Existing final-result compaction is not enough. Profiling indicates search uses about 88% of runtime and current result compaction 11.5%, limiting compaction-only upside to roughly 1.13×. |

Round 1 accepted no change. The campaign still uses the original Floyd implementation at `a34d29d`; the original baseline remains the best measured code. This is one no-improvement round, so proceed to Round 2.

## Round 2 idea board

All three candidates start independently from the unchanged `a34d29d` code baseline. GPU evaluation is serialized through the repository lock.

| Candidate | Change | Why it may be faster | Main risk | Success signal |
|---|---|---|---|---|
| R2-C1 smaller workgroups | Try 64- and 32-lane tiles instead of 256, updating tile math, WGSL workgroups and scan bounds together. | Reduce workgroup tail amplification and improve scheduling/occupancy when one lane runs much longer than its peers. | More tile summaries and CPU merge work can erase saved GPU time; 32 lanes increases summary traffic eightfold. | Exact totals/winners; repeated gain >=10%; compare tile sizes under same evaluator. |
| R2-C2 permuted candidate mapping | In complete 2^20 batches, swap low and high eight index bits so adjacent lanes share later suffix nibbles; store results at logical indices. | Group similar instruction streams to reduce branch divergence for prefixes whose early execution depends on high suffix nibbles. | Mapping must be bijective; shuffled result writes may hurt memory access; effect may depend on prefix. | Exact coverage and winner IDs for DEADBEE, 8888888 and 7777777; repeated gain >=10%. |
| R2-C3 short prologue before Floyd | Execute 4/8/16 ordinary VM steps first, terminate short halts early, then initialize both Floyd states and output counters from the reached state. | Avoid duplicate tortoise execution for short halting candidates while retaining exact cycle detection. | Extra prologue work may slow long-running/cyclic candidates, especially DEADBEE. | Exact outcomes/scores/winners, zero fallback, repeated gain >=10%. |

### R2-C1 initial measurement: 64-lane tiles

- Branch/commit: `codex/webgpu-10x-r2-workgroups-2026-12-12` / `9a3f4b8a4e41b16e264713d5c511e804acfa23e4`.
- Correctness: `node --test wide-gpu-reduction.test.js` passed 11/11; `npm run test:gpu` passed 5/5 under the repository GPU lock; runtime build and diff check passed.
- Fixed evaluator x3: median search rate **107.782M/s** (range **103.734–108.167M/s**), median end-to-end **0.9399s**, zero CPU fallback. Outcomes exactly matched baseline: 24,657,685 halted; 75,342,315 cycled; two length-16 winners; best score 178.
- Verdict: reject 64 lanes; it is about 5.7% slower than the initial x3 baseline. The smaller workgroup increased overhead without offsetting tail waste on this GPU/prefix. Candidate retained as a branch.

### R2-C3 initial measurement: 8-step prologue

- Branch/commit: `codex/webgpu-10x-r2-prologue-2026-12-12` / `0d83a61b70ddf7941c956b7c9a6c532eb0a47ce3`.
- Correctness: wide-GPU reduction tests passed 10/10; targeted prologue parity passed 1/1; GPU Playwright passed 6/6 under the repository lock. Fixtures cover halts around the handoff boundary, output totals, cycles, and self-modifying code.
- Fixed evaluator x3: median search rate **120.773M/s** (range **120.019–121.847M/s**), median end-to-end **0.8404s**, zero CPU fallback. Outcomes and both winner IDs exactly matched baseline.
- Verdict: no meaningful improvement. The rate is about 0.95% above a matched x5 baseline from Round 1 and is within benchmark variance; do not promote.

### R2-C2 initial measurement: permuted full-batch candidate mapping

- Branch/commit: `codex/webgpu-10x-r2-lane-map-2026-12-12` / `e569e2e8a1bcb0c41acf66451c39309270ba58c9`.
- Correctness: wide GPU unit tests passed 11/11; locked GPU test for a complete 1,048,576-candidate mapped batch plus a 257-candidate partial batch passed. It verified exact outcome accounting, winner score/ID against WASM, stable IDs and no fallback.
- Fixed evaluator x3: median search rate **211.999M/s** (range **198.649–212.902M/s**), median end-to-end **0.4833s**, zero CPU fallback. Outcomes matched baseline exactly: 24,657,685 halted; 75,342,315 cycled; two winners (same IDs); best score 178.
- Matched x5 follow-up: candidate median **213.083M/s** (range **196.734–215.564M/s**) versus same-session baseline **121.256M/s** (range **119.589–122.850M/s**), a **75.7%** gain. Candidate and baseline outcome totals and both winner IDs matched exactly.
- Prefix robustness checks (one 100M sample each, GPU-only): `8888888` measured 574.053M/s search, with 100M halted and zero winners; `7777777` measured 633.714M/s search, with 71,243,298 halted, 28,756,702 pruned and zero winners. These outcomes agree with prior records. The speedup is largest on the hard `deadbee` workload; simple halting-heavy prefixes already run faster.
- Exhaustive full 7/9 confirmation: **68,719,476,736** candidates completed in **350.0101s** at **196.345M/s** search and **196.336M/s** end to end, zero fallback. Halt/cycle totals and all three length-16 winner IDs exactly match the saved Floyd baseline. Full result: `results/full-7-nibble-suffix-deadbee-lane-mapped-gpu-only-2026-12-12.json`.
- Verdict: accept and promote. The full-range rate is **1.77×** the original 110.935M/s search baseline, a **77.0%** gain. The 10× target is not met: current full-range throughput is about **5.65× below** the 1.109B/s target. The permutation is only active for complete sequential 1,048,576 batches; it is a bijection, and it writes packed results to their logical candidate slots so stable compaction returns the original candidate IDs.

Round 2 is complete with one accepted candidate. Continue with Round 3 from the promoted lane-mapped implementation; this is still within the three-round campaign budget.

## Round 3 idea board

Round 3 starts from the promoted lane-mapped code at `9d6acbc`. It is the final round in the default campaign budget. Benchmarks remain serialized with the shared GPU lock.

| Candidate | Change | Why it may be faster | Main risk | Success signal |
|---|---|---|---|---|
| R3-C1 representative early-halt proof | For complete sequential batches only, let one representative lane run a bounded ordinary trace. If it halts without depending on the cells that vary across lanes, broadcast its exact halt/score to the whole workgroup; otherwise use the unchanged per-lane Floyd evaluator. Require that the fixed prefix proves the static output/store prune predicate is uniform. | The new mapping makes adjacent invocations share most suffix nibbles; some candidates may halt before reading the varying cells. One exact representative could replace duplicate executions for those groups. | Dependency tracking must account for instruction fetches, operands, self-modifying writes and output score. The fast path must never broadcast cycles or an uncertain trace. | Differential GPU/WASM coverage around the trace bound and varying-cell dependency; exact totals/winners on DEADBEE; repeatable gain >=10%. |
| R3-C2 skip irrelevant compaction | In the worker, skip winner compaction when a full 16-nibble assignment is guaranteed to have effective length >=7 and the batch's best output cannot create or tie a retained global winner. Continue aggregating all terminal outcome counts. | The exhaustive run spent about 66.5s (19%) compacting candidates although only three winners existed across 65,536 batches. | Must preserve ties, length-specific maxima, and zero-score short-program winners. Gate conservatively when every candidate is provably length >=7. | Exact winners/totals and zero fallback; benchmark shows meaningful end-to-end reduction. |
| R3-C3 bit-based effective length | Replace the per-candidate nibble loop with a leading-zero count on the 64-bit ID's two u32 halves, preserving the 16-nibble effective-length result. | Avoid repeated nibble extraction/loop control on the GPU hot path. | WGSL bit-count lowering and 64-bit boundary cases may vary; gain may be small after the GPU instruction schedule dominates. | Unit boundary coverage, exact prefix results, repeatable measured gain. |

## Round 3 results

All three candidates were implemented on isolated branches from the accepted lane-mapped campaign code, then correctness checked and GPU benchmarks serialized through the repository lock. Detailed trial summaries and final scores are stored in `results/round3-results-2026-12-12.json`.

| Candidate | Correctness | Search rate | Verdict |
|---|---|---:|---|
| R3-C1 representative trace proof (`9cedb27`) | GPU differential and Playwright GPU tests passed, including a full batch; exact outcomes/winners, zero fallback | 215.843M/s median x3; 210.261M/s end-to-end | Reject: no repeatable gain over lane mapping; representative trace work adds complexity without benefiting this workload. |
| R3-C2 skip irrelevant winner compaction (`6c50e69`) | Unit tests 13/13; GPU tests 6/6; exact outcomes/winners, zero fallback | Refined x5 median 264.201M/s (238.493–267.881M/s); 256.148M/s end-to-end; compaction 9.3ms | Accept and promote. Matched lane-mapped x5 baseline was 215.193M/s search and 209.688M/s end-to-end, a 22.8% / 22.2% improvement. The change skips only compaction when the assigned interval proves it cannot create or tie a retained winner; terminal counts continue to aggregate. |
| R3-C3 bit-based effective length (`a9494be`) | Boundary/unit tests 12/12; GPU tests 6/6; exact outcomes/winners, zero fallback | 204.290M/s median x3; 194.062M/s end-to-end | Reject: about 4.1% below the lane-mapped x3 search rate. |

### Exhaustive confirmation of accepted R3 code

- Promoted code includes the lane mapping and safe winner-compaction skip (`378fdf0` campaign commit).
- Full 7/9 DEADBEE range: **68,719,476,736** candidates in **284.8019 s**, **241.303M/s** search and **241.289M/s** end-to-end. There were zero fallback candidates and 28 heartbeat messages.
- Exact outcomes: 14,484,670,665 halted and 54,234,806,071 cycled; no pruned candidates or errors. All three length-16 winners (best score 1314) match the original baseline IDs exactly.
- The compaction-skip candidate's x5 median is the best repeated score; the full run was slower than its sample estimate but still faster than prior exhaustive lane mapping. Raw exhaustive output is stored in `results/full-7-nibble-suffix-deadbee-winner-compaction-skipped-gpu-only-2026-12-12.json`.
- Compared with the original full-range baseline (110.925568M/s end-to-end), the accepted full-range result is **2.175×** faster. The 10× objective is not met; the target is 1.109B/s, about 4.60× above the final full-range rate. The campaign reached its three-round budget, so further optimization requires a new campaign.
