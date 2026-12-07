# Browser evaluator baseline

This directory contains the React volunteer client, its Storybook presentation
states, and a browser correctness and search harness. The
single-candidate CPU path runs the resumable C++ core compiled to WASM in a
dedicated Web Worker. The candidate evaluator can also try WebGPU with
`solver.wgsl` and send pending/error candidates to the CPU evaluator. The
full-space range search can use the parallel WGSL kernel in
`solver-search.wgsl`; candidates exceeding its 256-instruction slice complete
through the exact packed WASM aggregate evaluator. CPU-only search remains
available for comparison. The React client connects this evaluator surface to
the local campaign service without starting compute on page load.

Run configuration supports Auto or an explicit CPU worker count from one to
eight. Auto uses `max(1, navigator.hardwareConcurrency - 2)`, capped at eight;
if the browser does not report a count, it uses one worker. Multicore WASM
remains selectable even when WebGPU is available. The speed test measures
single-worker WASM, the configured multicore WASM count when greater than one,
and WebGPU when available, then saves the fastest measured backend as the
device's default. Each phase measures 30 seconds after warm-up.

## Build and run

The React app composes the view components in `app/src/views.jsx` and loads
account, campaign, device-check, and leaderboard state through the site
controller. Run the local API service first, then use Vite for the live React
page. Vite proxies API calls and evaluator assets to the local service while
serving the React source with hot module replacement (HMR):

The **Generalize** page runs one candidate in a dedicated worker through the
canonical C++ WASM evaluator. Its versioned `i4917_evaluate_candidate_with_accesses`
export returns the complete outcome, conservative 16-cell access mask, and
cells used exclusively as `OUTPUT` values. Those output-only cells may vary
inside their decimal-width class (`0–9` or `A–F`) without changing the score;
untouched declared cells use `*` for the full `0–F` range. Padded cells remain
fixed at zero. Sample variants are local spot checks and do not create a run or
contact allocation and receipt endpoints. Rebuild the WASM target after
changing the C++ evaluator or its exports.

```sh
npm --prefix web/local run build:runtime
npm --prefix web/local start
```

In another terminal, start the React development server:

```sh
npm --prefix web/browser run dev:app
```

The Vite proxy targets `127.0.0.1:8000` by default. If another local service
uses that port, set `P18_PORT` for the local runtime and `P18_API_TARGET` for
Vite to the same alternate port.

Open <http://localhost:5174>. React view and stylesheet edits hot reload in
the page; changes to the local evaluator/runtime require rebuilding or
restarting that runtime. To inspect the component stories independently,
start Storybook in another terminal:

```sh
npm --prefix web/browser run storybook:lan
```

Open <http://localhost:6007>. The default Storybook command uses port 6006;
`storybook:lan` uses 6007 so it can run alongside another Storybook instance.
Vite and Storybook bind to all network
interfaces, so their ports can also be opened from another device on the same
network using this machine's LAN address. Both use HMR: React component and
story edits update without restarting the service. The stories cover guest and signed-in views,
campaign setup, device detection states, active and paused runs, and leaderboard
states. They use presentation fixtures; they do not start evaluator workers.
The production bundle can also be built with
`npm --prefix web/browser run build:ui`, and the React page is served at `/` by
the local runtime.

React page browser checks (no WASM build needed) run with:

```sh
npm --prefix web/browser run test:controllers
npm --prefix web/browser run test:app
```

## Evaluator build and run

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

Install Node.js and the Playwright Chromium runtime once:

```sh
cd web/browser
npm install
npx playwright install chromium
```

Build the WASM target as above, then run browser functionality tests from
`web/browser`:

```sh
npm test
npm run test:gpu
npm run test:headed
npm run test:ui
```

Playwright starts a local static server automatically. The checks cover the
WASM worker's halt and output result, cycle detection, invalid-ID validation,
the length-one browser search result, and a visual snapshot. `test:gpu` runs
the single-candidate and exhaustive length-three WebGPU parity checks. It
launches Playwright Chromium with `--enable-unsafe-webgpu --use-angle=metal`,
which exposes Chromium's Metal adapter in headless mode on macOS. The default
`npm test` remains usable on hosts without a GPU and skips its optional
WebGPU candidate check when no adapter is available. `test-results/` and
`playwright-report/` are generated locally and ignored by git.

Run the browser search benchmark (all six full spaces by default) from this
directory after building WASM:

```sh
npm run benchmark
npm run benchmark -- 4 5 6
npm run benchmark:gpu
```

Each JSON line reports elapsed time, candidate IDs per second, evaluated and
statically pruned counts, terminal classifications, and the best output found.
The default command measures exhaustive packed-WASM CPU search. The GPU command
uses the same browser flags as `test:gpu`; retain its results separately because
GPU dispatch, readback, and bounded-slice completion have different costs.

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

Both WGSL paths directly evaluate candidates with exact machine memory,
instruction pointers, registers, output counters, and complete-state cycle
detection. Range search dispatches up to 8,192 candidates at a time and finishes
candidates still running after 256 instructions from their canonical start
using the exact WASM aggregate evaluator. GPU partial state is not imported
into the C++ continuation. GPU range search supports lengths 1–8; CPU-only
aggregate range search supports lengths 1–6. Length 8 contains 4,294,967,296
IDs before the zero-leading prefix is skipped. Length 7 and 8 measurements and
the comparison with native Metal are in
[WEBGPU_LENGTH_7_8.md](benchmarks/WEBGPU_LENGTH_7_8.md).
