# Browser evaluator baseline

This directory contains a small, static correctness harness for one candidate.
The CPU path runs the resumable C++ core compiled to WASM in one ordinary
dedicated Web Worker. The automatic path attempts a real WebGPU adapter,
compiles and runs `solver.wgsl`, and sends pending/error candidates to that same
CPU evaluator. It has no site, coordinator, persistence, or campaign logic.

## Build and run

Install Emscripten and CMake, then from the repository root:

```sh
emcmake cmake -S c-impl -B build/browser-wasm \
  -DI4917_BUILD_TESTS=OFF -DI4917_BUILD_CLI=OFF
cmake --build build/browser-wasm --target i4917-wasm
python3 -m http.server 8000 --directory web/browser
```

Open <http://localhost:8000>. `localhost` is a secure context for WebGPU. The
WASM target compiles only `machine.cpp`; the CMake Emscripten branch disables
CLI11, tests, Objective-C++, Foundation, and Metal. It needs neither pthreads
nor SharedArrayBuffer nor cross-origin isolation.

## Tests

Native differential tests (including exhaustive candidate domains through
length 4 and resumable comparisons through length 3):

```sh
cmake -S c-impl -B /tmp/4917-browser-native -DI4917_BUILD_TESTS=ON
cmake --build /tmp/4917-browser-native --parallel
ctest --test-dir /tmp/4917-browser-native --output-on-failure
bun web/browser/test-range.js
```

The C++ tests compare terminal outcomes, steps, scores, and final machine state
for resumable runs at instruction budgets 1, 2, and 7. They also check pending
scores, explicit output-overflow errors, invalid inputs, checkpoint
serialization/restoration (including truncated-checkpoint rejection), candidate
encoding, range validation, and the length-16 exclusive endpoint. The JS range test checks
decimal-string/BigInt behavior and exact low/high u32 conversion.

## Limits of this baseline

The WGSL path directly evaluates one candidate with exact two-word memory, ID,
and output counters and complete-state cycle comparison, up to a 256-instruction
GPU slice. It is a correctness baseline, not a throughput implementation.
Pending GPU candidates are evaluated from their canonical start on CPU; GPU
partial state is not imported into the C++ continuation. The C++ continuation
retains all visited states and exposes a versioned checkpoint byte format, but
the browser harness does not persist those checkpoints across worker/browser
restarts.
The harness currently supports one candidate per run and does not aggregate
winner counts or tied winners.
