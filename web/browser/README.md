# Browser evaluator baseline

This directory contains the React volunteer client, its Storybook presentation
states, and a browser correctness and search harness. The
single-candidate CPU path runs the resumable C++ core compiled to WASM in a
dedicated Web Worker. The candidate evaluator can also try WebGPU with
`solver.wgsl` and send pending/error candidates to the CPU evaluator. The
full-space range search can use the parallel WGSL kernel in
`solver-search.wgsl`; candidates exceeding its 256-instruction slice complete
through the exact packed WASM aggregate evaluator. CPU-only search remains
available for comparison. Assigned length-16 campaign ranges use the separate
parallel `solver-search-wide.wgsl` kernel with split 64-bit candidate IDs;
candidates that exceed the GPU instruction budget complete through the exact
resumable WASM evaluator. Device speed checks exercise this same length-16
assigned-range path rather than extrapolating from the short full-space search.
Length-16 range workers publish batch progress and send ten-second heartbeat
updates while a GPU batch or exact WASM fallback is still running; the live-run
panel labels the active phase and keeps the last confirmed candidate count.
The React client connects this evaluator surface to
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
bun run --cwd web/local build:runtime
bun run --cwd web/local start
```

In another terminal, start the React development server:

```sh
bun run --cwd web/browser dev:app
```

The Vite proxy targets `127.0.0.1:8000` by default. If another local service
uses that port, set `P18_PORT` for the local runtime and `P18_API_TARGET` for
Vite to the same alternate port.

Open <http://localhost:5174>. React view and stylesheet edits hot reload in
the page; changes to the local evaluator/runtime require rebuilding or
restarting that runtime. To inspect the component stories independently,
start Storybook in another terminal:

```sh
bun run --cwd web/browser storybook:lan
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
`bun run --cwd web/browser build:ui`, and the React page is served at `/` by
the local runtime.

React page browser checks (no WASM build needed) run with:

```sh
bun run --cwd web/browser test:controllers
bun run --cwd web/browser test:app
```

## Evaluator build and run

Install Emscripten and CMake. From the repository root, build the React app,
local service, and evaluator assets, then start the service:

```sh
bun run --cwd web/local build:runtime
bun run --cwd web/local start
```

Open <http://localhost:8000>. `localhost` is a secure context for WebGPU. The
WASM target compiles only `machine.cpp`; the CMake Emscripten branch disables
CLI11, tests, Objective-C++, Foundation, and Metal. It needs neither pthreads
nor SharedArrayBuffer nor cross-origin isolation.

## Tests

Install Node.js 22 or newer and Bun (the package manager), install both workspace dependencies, and install
Playwright Chromium once:

```sh
bun install --cwd web/browser --frozen-lockfile
bun install --cwd web/local
bun run --cwd web/browser playwright install chromium
```

The canonical Playwright configuration is
[`playwright.unified.config.js`](playwright.unified.config.js). It defines
`app`, `service`, and `webgpu` projects. The optional `live-local` project is
added only when `P18_E2E_BASE_URL` or `P18_PUBLIC_ORIGIN` is set. The normal
Playwright run selects `app` and `service`; WebGPU and the live seeded journey
are intentionally opt-in.

The `app` and `service` projects now run the same React journeys in two serving
modes: Vite preview and the built assets served directly by the local service.
The local service serves the build's hashed worker and WASM files from
`/assets/`; it does not load a second run UI script. Run lifecycle orchestration
belongs to `app/src/controllers/run-controller.js`, while the React pages render
its subscribed state.

From `web/browser`, use these commands:

```sh
bun run test:controllers       # Browser controller/helper node:test cases
bun run test:app               # App Playwright project
bun run test:e2e               # App and isolated local-service Playwright projects
bun run test:gpu               # WebGPU project; needs supported GPU/browser setup
bun run benchmark:gpu:length16 # bounded CPU/WebGPU comparison for assigned length-16 ranges
bun run test:e2e:local         # Seeded live journey against an explicit local origin
bun run test:all               # Controller, service, and ordinary browser checks
bun run playwright:ui:desktop  # Unified test tree in a desktop window
bun run playwright:ui:browser  # Same test tree in a browser at the printed URL
```

The assigned length-16 benchmark accepts `--count=`, `--prefix=` (seven hex
nibbles), `--intensity=low|balanced|high`, `--cpu-count=`, `--repeats=`,
`--progress-interval-ms=`, and `--batch-size=`. Each run constructs the same length-16 assignment
used by the service: a seven-nibble prefix and an exclusive interval within its
remaining nine nibbles (2^36 candidates). `--count` sets the measured prefix
of that suffix interval; it defaults to 65,536 and can cover the full suffix
range. WebGPU dispatches up to 65,536 candidates per batch by default. For example,
`bun run benchmark:gpu:length16 -- --count=8192 --prefix=8000000` compares an
8,192-candidate assigned interval. Results report repeated median search-only
rate separately from end-to-end rate, which includes worker startup,
initialization, and shader compilation. GPU-completed and exact-WASM fallback
counts are separate, and a CPU run over the same initial interval verifies
that result summaries match. To exercise a long WebGPU run and its 10-second
heartbeats without an hours-long CPU comparison, use a small `--cpu-count=`,
for example `--count=33554432 --cpu-count=8192 --prefix=deadbee`. The default
prefix has a mix of direct GPU results and exact-WASM fallbacks. `8000000`
remains useful as a synthetic GPU-only kernel benchmark, but the local server
now certifies and skips that prefix because every suffix member prints only
`0` and halts; the benchmark constructs its assignment directly and bypasses
the server allocator. Large samples on this prefix also return one tied result
per candidate and can consume substantial browser memory.

To capture a Chrome Performance trace for the final repeat, pass `--trace=` with
an output path:

```sh
bun run benchmark:gpu:length16 -- --prefix=deadbee --count=100000000 \
  --repeats=3 --intensity=high --trace=playwright-report/gpu-trace.json
```

The trace captures worker execution, user-timing phase labels, browser/V8
activity, and available GPU/Viz events. GPU trace mode also enables Chrome's
WebGPU developer features and requests the optional `timestamp-query` feature
when the adapter supports it. It samples at most 128 compute passes, resolves
the timestamps once after the search, and writes per-pass GPU durations and
support status into the trace metadata and benchmark JSON output. It also
records each tile's maximum Floyd iteration count and reports the max, median,
95th percentile, and mean of those per-tile maxima for each search batch. This
counter is only enabled in trace mode. Unsupported adapters continue with the
browser trace and existing submit-to-readback spans.
Open the JSON from Chrome DevTools' Performance panel. Profiling adds overhead,
so use an ordinary benchmark run for throughput comparisons; use the trace to
find CPU aggregation, GPU readback, and between-batch delays. The trace file is
written under the ignored `playwright-report/` directory by default in this
example.

`test:all` runs browser controller/helper `node:test` cases, then
`web/local`'s service/evaluator suite, then the ordinary Playwright `app` and
`service` projects. The local suite builds the native replay worker, WASM
evaluator, UI bundle, and evaluator manifest, so it requires CMake, a C++
toolchain, and Emscripten. It uses isolated test databases. It does not need
ngrok, OAuth credentials, inbox access, seeded accounts, or GPU support.

The Playwright UI launchers use the same central configuration and project
names as the CLI. The desktop and browser UI expose WebGPU for individual
selection; the browser launcher chooses the next available UI port starting
at `PLAYWRIGHT_UI_PORT` (default `9323`). Playwright's app and service test
servers also choose available ports starting at `P18_APP_TEST_PORT` (`4173`)
and `P18_TEST_PORT` (`8000`). Set either variable to request a specific free
port.

The seeded live journey is separate from `test:all`. Seed the local test users
with `bun run --cwd web/local auth:seed-dev-users`, start the local service,
and set an explicit origin before running it:

```sh
P18_E2E_BASE_URL=http://127.0.0.1:8000 bun run test:e2e:local
```

This journey requires the development-only seeded accounts and a local runtime;
it does not require email access. Do not point it at production. WebGPU checks
use Chromium flags for WebGPU and require browser/hardware support; they are
not part of `test:all`. Playwright artifacts in `test-results/` and
`playwright-report/` are generated locally and ignored by git.

Run the browser search benchmark (all six full spaces by default) from this
directory after building WASM:

```sh
bun run benchmark
bun run benchmark -- 4 5 6
bun run benchmark:gpu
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
