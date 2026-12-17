# Native assigned-range benchmark (macOS)

**Date:** 2026-12-18  
**Hardware:** Mac16,7, Apple M4 Pro, 20-core GPU  
**OS:** macOS 27.2.1  

## Full assigned-range run

**Evaluator:** `machine-1`, build `0353bd05510aeb7bcdebc598496dfc2a80518982a710a0e04423af6fc7a83f53`
**Workload:** full nine-nibble suffix (`2^36` candidates) for prefix `deadbee`; elapsed time excludes process startup and backend/device/shader initialization.

| Backend | Candidates | Elapsed | Candidates/s | Halted | Cycled | Pruned | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| Metal GPU | 68,719,476,736 | 1,698.28 s (28m 18s) | 40,464,155 | 14,484,670,665 | 54,234,806,071 | 0 | 0 |

Outcome totals exactly cover the assigned range. The complete run rate is lower
than the initial one-million-candidate slices and is the representative
throughput to use for this assignment on this machine.

## One-million-candidate slice comparisons

**Evaluator:** `machine-1`, build `b9d06afb09dae2bee8caf1ef0f81e2283b68f47bf08eec13826f8218be5e05d0`
**Workload:** same one-million-candidate slice starting at suffix zero for each seven-nibble prefix. The reported elapsed time covers solver work but excludes process startup and backend/device/shader initialization.

| Prefix | Backend | Candidates/s | Elapsed | Halted | Cycled | Pruned | Errors |
|---|---|---:|---:|---:|---:|---:|---:|
| `8888888` | Metal GPU | 190,407,845 | 0.0055 s | 1,048,576 | 0 | 0 | 0 |
| `8888888` | C++ CPU | 47,166,759 | 0.0222 s | 1,048,576 | 0 | 0 | 0 |
| `7777777` | Metal GPU | 179,991,139 | 0.0058 s | 677,283 | 0 | 371,293 | 0 |
| `7777777` | C++ CPU | 41,302,101 | 0.0254 s | 1,048,576 | 0 | 0 | 0 |
| `deadbee` | Metal GPU | 77,558,590 | 0.0135 s | 344,310 | 704,266 | 0 | 0 |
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
```
