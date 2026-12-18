# Native assigned-range benchmark (macOS)

**Date:** 2026-12-18  
**Hardware:** Mac16,7, Apple M4 Pro, 20-core GPU  
**OS:** macOS 27.2.1  

## Full assigned-range run

**Evaluator:** `machine-1`, build `0353bd05510aeb7bcdebc598496dfc2a80518982a710a0e04423af6fc7a83f53`
**Workload:** full nine-nibble suffix (`2^36` candidates) for prefix `deadbee`; elapsed time excludes process startup and backend/device/shader initialization.

| Backend | Candidates | Elapsed | Candidates/s | Halted | Cycled | Pruned | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| Metal bounded search + exact CPU fallback (256-step GPU budget) | 68,719,476,736 | 1,698.28 s (28m 18s) | 40,464,155 | 14,484,670,665 | 54,234,806,071 | 0 | 0 |

Outcome totals exactly cover the assigned range. The complete run rate is lower
than the initial one-million-candidate slices and is the representative
throughput to use for this assignment on this machine. This was not a
GPU-only run: candidates still unresolved after the Metal Brent budget were
completed by the exact C++ evaluator on the CPU.

## Exact GPU-only assigned-range run

**Evaluator:** `machine-1`, build `ce4b2cb3bed371e9f389308cf37c4f1883b093bb22e45903b6498552f9510b1d`
**Workload:** the same full nine-nibble suffix (`2^36` candidates) for prefix
`deadbee`. The Metal kernel runs exact Floyd tortoise-and-hare cycle detection
and counts output on the GPU. The host only tallies results and winner buckets;
it does not simulate unresolved candidates on the CPU.

| Backend | Candidates | Elapsed | Candidates/s | Halted | Cycled | Pruned | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| Exact Metal GPU | 68,719,476,736 | 341.34 s (5m 41s) | 201,320,669 | 14,484,670,665 | 54,234,806,071 | 0 | 0 |

The full-range outcome totals exactly match the bounded-Metal/CPU-fallback
run. Exact GPU-only evaluation is **4.97x faster** than that earlier full run,
and **1.81x faster** than the browser WebGPU full-range result recorded on
2026-12-12 (110,925,568 candidates/s). The browser comparison was run on a
different date/build, so treat it as a useful reference rather than a
controlled same-build comparison. The full machine-readable result is saved
in [`results/assigned-range-deadbee-exact-metal-gpu-only-2026-12-18.json`](results/assigned-range-deadbee-exact-metal-gpu-only-2026-12-18.json).

A one-million-candidate startup slice measured 74,248,390 candidates/s in
0.0141 s; it is dominated by dispatch and should not be used to predict the
full assignment rate.

## One-million-candidate slice comparisons

**Evaluator:** `machine-1`, build `b9d06afb09dae2bee8caf1ef0f81e2283b68f47bf08eec13826f8218be5e05d0`
**Workload:** same one-million-candidate slice starting at suffix zero for each seven-nibble prefix. The reported elapsed time covers solver work but excludes process startup and backend/device/shader initialization.

| Prefix | Backend | Candidates/s | Elapsed | Halted | Cycled | Pruned | Errors |
|---|---|---:|---:|---:|---:|---:|---:|
| `8888888` | Metal GPU | 190,407,845 | 0.0055 s | 1,048,576 | 0 | 0 | 0 |
| `8888888` | C++ CPU | 47,166,759 | 0.0222 s | 1,048,576 | 0 | 0 | 0 |
| `7777777` | Metal GPU | 179,991,139 | 0.0058 s | 677,283 | 0 | 371,293 | 0 |
| `7777777` | C++ CPU | 41,302,101 | 0.0254 s | 1,048,576 | 0 | 0 | 0 |
| `deadbee` | Metal bounded + exact CPU fallback | 77,558,590 | 0.0135 s | 344,310 | 704,266 | 0 | 0 |
| `deadbee` | C++ CPU | 11,873,181 | 0.0883 s | 344,310 | 704,266 | 0 | 0 |

Metal and CPU agree on halted/cycled totals when static pruning does not apply;
the `7777777` Metal run accounts for 371,293 statically pruned no-output
candidates, which the exact CPU path evaluates and counts as halted. Both paths
produced the same retained winner sets in the conformance test. The mixed
`deadbee` slice shows a 6.5x throughput improvement; the simpler prefixes show
4.0x and 4.4x. These are adjacent one-million-candidate slices, not full
`2^36` suffix assignments, so they are a smoke benchmark rather than a
full-range completion estimate.

Reproduce through the repository-wide GPU lock so only one worktree executes a
Metal workload at a time:

```sh
node web/browser/scripts/gpu-lock-runner.js ./build/native-client/4917-agent \
  benchmark-range --prefix deadbee --suffix-start 0 --count 1048576
node web/browser/scripts/gpu-lock-runner.js ./build/native-client/4917-agent \
  benchmark-range --prefix deadbee --suffix-start 0 --count 1048576 --backend cpu
node web/browser/scripts/gpu-lock-runner.js ./build/native-client/4917-agent \
  benchmark-range --prefix deadbee --suffix-start 0 --count 68719476736
```
