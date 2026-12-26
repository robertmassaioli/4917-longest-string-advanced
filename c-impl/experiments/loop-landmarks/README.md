# Loop landmarks experiment

Tests checking for repeats only where a loop has to pass: a jump back or a wrap past cell 15. Results are in
[the report](../../benchmarks/loop-landmarks-hill-climb-2026-12-27.md). Nothing here is part of the product.

- `count_steps.cpp`: steps, comparisons and missed loops for each detector.
- `plain_search.hpp`, `evaluate_plain.cpp`: the one-program-at-a-time CPU search. Arguments: `BLOCKS SEED THREADS`.
- `gpu-variants.mjs`, `evaluate-gpu.mjs`: WebGPU variants, compared with the product shader for every candidate.
- `metal-exact-landmarks.patch`, `metal_drive.mm`: the Metal version and the program that timed it.
- `tree-table-1024.patch`: a larger repeat table for the tree search.

The searches they compare against have since moved: `evaluate_plain.cpp` and `tree-table-1024.patch` need commit
`8628066`, and the GPU changes are now in the product (proposal 053).

Run from the repository root. The C++ files need `-Ic-impl/include -Ic-impl/src` and `c-impl/src/machine.cpp`.
`metal_drive.mm` also needs `metal_search.mm`, `range_search.cpp`, `-DI4917_METAL_BACKEND_LIBRARY`, the Foundation
and Metal frameworks, and Apple's compiler (`xcrun --sdk macosx clang++`).
