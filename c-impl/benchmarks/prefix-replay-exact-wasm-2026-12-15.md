# Exact-source prefix replay: native C vs WASM — 2026-12-15

## Implementation

The existing device speed-test WASM adapter does not compile the standalone
native prefix replay CLI. This experiment adds an Emscripten pthread build of
the exact same `c-impl/experiments/backtracking-parallel/prefix_replay.c`
source. It keeps the search algorithm, task splitting, five-worker count,
argument parsing, and result accounting unchanged. The Emscripten target runs
under Node.js using a five-thread WASM pthread pool.

Build with `npm --prefix web/local run build:wasm`. Then run the paired
benchmark with `python3
c-impl/experiments/backtracking-parallel/benchmark_exact_wasm.py --length 8
--repeats 3`. The harness compiles the same C file natively with `clang -O3`,
alternates native and WASM run order, measures wall time externally, and
requires exact parity across all semantic result fields for every run.

## Length-8 results

Both implementations searched the full 4,294,967,296-program length-8 space
with five workers. Their full result fields matched, including 3,273,549,636
candidate evaluations, 752,982,204 statically pruned candidates, 2,960,459,748
halts, 313,089,888 cycles, zero errors, best score 482, 102 winners, and first
winner `[1,8,10,14,4,2,4,15]`.

| Runtime | Wall-time runs | Median | Equivalent full-space throughput |
|---|---:|---:|---:|
| Native C | 16.378, 16.378, 16.450 s | **16.378 s** | **262.2M programs/s** |
| Exact-source WASM in Node.js | 24.125, 24.121, 24.222 s | **24.125 s** | **178.0M programs/s** |

The WASM build delivered **67.9% of native C throughput** and took **1.47×**
as long, an extra 7.75 seconds for this length-8 run. This is a much closer
comparison than the browser device page’s earlier prefix-block rate: that page
still measures its separate adapter on selected length-16 blocks and
extrapolates a length-9 estimate, rather than running this full length-8 CLI
search.

The benchmark was run locally on the same machine for both versions. Native C
used Apple Clang `-O3`; WASM used Emscripten `-O3`, Node.js, and five WASM
pthread workers. The comparison isolates the compiled runtime better than the
device-page sample, though each runtime still has its own thread scheduling and
compiler code generation.
