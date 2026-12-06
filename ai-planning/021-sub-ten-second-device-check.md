# 021: Calibrate browser search in under ten seconds

**Status:** Proposed
**Created:** 2026-12-06

## Open questions

### Q1. Should one device check measure every available backend or only the
selected backend?

**Why it matters:** CPU and WebGPU measurements are useful for choosing a
backend and estimating completion time, but preparing both backends consumes
time even when the volunteer has selected one. WebGPU adapter and pipeline
initialization can also be slow on a cold browser session.

**Worked example:** A volunteer selects CPU mode on a machine that also has a
WebGPU adapter. Measuring both rates helps them compare modes, but preparing
and warming up unused WebGPU work may delay the CPU estimate. Conversely,
measuring only the selected backend gives no GPU comparison until they switch
modes.

**Options:**

- **A — Always calibrate both available backends.** Present comparable CPU and
  GPU estimates after one device check, using a shared wall-clock budget.
- **B — Calibrate only the selected backend.** Finish sooner when the user has
  already chosen a mode, but require another check after switching modes.
- **C — Always calibrate CPU; calibrate WebGPU only in Automatic or GPU mode.**
  Preserve a CPU fallback estimate while avoiding GPU setup in explicit CPU
  mode.

**Recommendation: A for Automatic mode, B for an explicitly selected backend.**
Automatic mode needs enough evidence to select/report available throughput.
An explicit CPU or GPU choice should not prepare an unused backend. Reuse
valid, versioned measurements from the current browser session rather than
repeating preparation when settings change.

## Summary

Replace the current full length-four device benchmark with a time-bounded
calibration that executes the production search algorithm on real candidate
IDs. The device check must normally finish in at most ten seconds, including
worker startup, module or pipeline compilation, warm-up, and UI delivery.
Throughput measurements exclude preparation and warm-up so they represent
steady-state search rather than cold-start latency.

Use bounded samples from the largest useful search length supported by each
backend: length 6 for the current WASM CPU range search, and length 8 for the
current WebGPU range search. Run an additional short, same-length sample when
an apples-to-apples CPU/WebGPU comparison is needed. Never run a whole length-6
CPU space or whole length-8 GPU space just to calibrate. Adapt the sampled ID
count to a small timed window and the shared deadline.

## Current behavior and problem

The device-detection controller currently runs the full nonzero-leading
length-four search on WASM CPU and then on WebGPU, each in a separate worker.
It sets a 15-second timeout for each backend, so the combined check may take
up to 30 seconds, excluding time for delayed browser timers. On the recorded
M4 Pro baseline, the complete length-four CPU search takes about 22 ms and the
GPU search about 11 ms. These are too short for a stable rate measurement on
many devices and mostly measure dispatch overhead on WebGPU.

Length six is the largest full-space CPU search currently supported, but the
recorded M4 Pro CPU run takes about 13.6 seconds. It is not suitable as an
unbounded device check. WebGPU supports lengths through eight; a full length-
eight search takes about 325 seconds in the recorded Chromium run. The
calibration therefore needs a bounded interval API, not a smaller full-space
search or an arbitrary longer timeout.

The worker's existing elapsed time begins after WASM initialization on CPU and
after adapter/device/pipeline/buffer setup on GPU. This usefully excludes some
cold setup from its rate, but the check does not expose preparation time,
perform a clearly separated algorithm warm-up, or enforce one combined
ten-second deadline.

## Goals

- Finish the visible device check within a ten-second wall-clock budget on
  ordinary supported devices, including backend preparation and warm-up.
- Measure the same WASM and WebGPU search algorithms used for real candidate
  work, not a synthetic instruction loop or a single candidate.
- Exclude worker startup, WASM download/compile/initialization, WebGPU
  adapter/device/pipeline setup, buffer allocation, and explicit warm-up from
  the reported steady-state rate.
- Bound both candidate count and elapsed time, so a slow or thermally
  constrained device cannot make calibration run for an uncontrolled period.
- Use sufficiently large samples and repeated timing windows to reduce clock
  resolution and short-run noise.
- Record the sample length, range, backend, preparation time, warm-up time,
  measured time, rate, and quality of the estimate.
- Keep the search responsive and cancellable; calibration must not consume a
  campaign assignment or submit candidate results.

## Non-goals

- Guaranteeing a precise completion time from a short benchmark. The result is
  an estimate that changes with power, thermal state, browser scheduling, and
  background activity.
- Running a full length-six CPU search or full length-eight GPU search during
  device detection.
- Treating WebGPU and WASM candidates per second as directly comparable when
  their measured program lengths differ.
- Replacing the campaign's correctness tests, capability self-tests, or
  server-side validation with a speed measurement.
- Claiming the browser will allow a check to finish in ten seconds while the
  page is suspended, the device sleeps, or the user closes the tab.

## Sample design and program lengths

Use the real range-search entry points and range codec. Add an explicit
`beginId` and `count` to calibration requests so workers can search a bounded
half-open interval `[beginId, beginId + count)` while using the same candidate
decoding, pruning, simulation, aggregation, GPU readback, and exact CPU
fallback as production. Check endpoints with the shared range helpers.

| Backend | Timed search length | Why | Sample policy |
|---|---:|---|---|
| WASM CPU | 6 | It is the longest length supported by the current CPU range-search API and is more representative than length 4. A full space is too slow, so only bounded subranges are measured. | Warm with a small length-6 interval; measure several deterministic, disjoint length-6 intervals until the CPU budget is used or the shared deadline is near. |
| WebGPU | 8 | It is the longest length supported by the current GPU range-search API and is closest to the nine-nibble suffix workload. It exercises GPU summary/readback and the exact WASM completion path. | Warm with a small length-8 dispatch; measure bounded length-8 intervals. Cap total measured time and IDs; do not exhaust the length-8 space. |
| CPU/WebGPU comparison | 6 | Both current backends support it, so a short paired sample can compare like-for-like candidate IDs and workload. | Reuse identical deterministic length-6 intervals, measured sequentially to avoid CPU/GPU contention. Keep this comparison separate from the length-8 GPU estimate. |

The browser's real assignment is a nine-nibble candidate range. Length-eight
GPU throughput is a proxy for that workload, not a guarantee that every
nine-nibble assignment has identical cost. If the production evaluator later
supports a direct nine-nibble or full-assignment calibration path, use that
path instead. Do not label a length-six CPU rate and a length-eight GPU rate as
a strict backend speedup comparison; show the measured length beside each
rate and estimate.

Choose sample intervals deterministically from across the valid domain, rather
than always timing the first IDs. Exclude candidate IDs that the canonical
search algorithm excludes, including the known leading-zero prefix, exactly
as production does. Spread windows across low, middle, and high IDs so a
special easy prefix does not dominate the result. Do not persist sample
outcomes or count them as contributed campaign work.

## Timing, warm-up, and the ten-second budget

Start one monotonic overall deadline when the visitor presses the device-check
action. Set a worker deadline below ten seconds (for example, 9 seconds) to
leave time for cancellation, result delivery, and UI rendering. Keep a
controller-side watchdog at ten seconds as a last resort. The exact internal
budget is configurable, but no backend gets an independent 15-second timeout.

For each backend selected for calibration, report two distinct phases:

1. **Preparation and warm-up:** Start the worker; fetch and instantiate WASM,
   or request a WebGPU adapter/device and compile the shader/pipeline; allocate
   buffers; run the backend self-test; then execute a small untimed search
   interval using the same search algorithm and length that will be timed.
   Record this total separately. If preparation or warm-up exhausts that
   backend's budget, return a usable status such as “available, rate not
   measured” instead of extending the overall check.
2. **Timed samples:** Reset per-sample counters and start `performance.now()`
   only after preparation and warm-up complete. Measure the complete
   range-search operation, including candidate aggregation and, for WebGPU,
   readback and exact WASM completion. Stop the timer after the summary is
   available. Never include shader compilation or first-use setup in the
   steady-state candidate rate.

Reserve a fixed maximum calibration window for each backend and share the
overall deadline across all selected backends. A practical initial budget is
up to 1.5 seconds of measured CPU samples, up to 1.5 seconds of measured GPU
samples, plus bounded preparation/warm-up time and a delivery margin. If both
backends are being prepared, perform independent initialization in parallel
only if it does not run timed samples concurrently. Measure timed CPU and GPU
samples sequentially to avoid contention distorting their rates. If a backend
is unavailable, fails its self-test, or exceeds its allotted preparation
budget, skip it and continue with the other backend.

On each timed window, report `candidateIdsVisited / elapsedSeconds` as the
primary rate because assignment progress counts visited IDs. Also retain
evaluated candidates per second after static pruning as a diagnostic. Use at
least three timing windows where the deadline permits, and report the median
rate. If only one window fits, label the result low confidence. Do not round a
very short window into a confident rate; extend the sample or return a
low-confidence estimate.

## Adaptive sample sizing

The candidate count must be chosen from a pilot and a deadline, not assumed to
run at a reference-device rate:

1. Run one short untimed warm-up interval at the selected backend's sample
   length.
2. Run a small timed pilot interval, bounded to a short maximum duration.
3. Estimate the count for each following window from observed pilot rate and
   the target window duration. Clamp it to a safe maximum ID count and the
   remaining calibration budget.
4. If the pilot is too short to resolve reliably, enlarge the next window. If
   it is slow, shrink the count. Stop the sample on either its time budget or
   its candidate cap.
5. Use disjoint intervals for subsequent windows and stop before the global
   deadline, leaving time to terminate workers and show results.

Check for cancellation and the monotonic deadline between search chunks and
GPU dispatches. A single non-yielding WASM call or device queue operation must
not be so large that it can overrun the remaining budget materially. Tune
chunk sizes to keep cooperative cancellation responsive.

## Results and user interface

Return a versioned calibration record per backend with at least:

```text
backend, evaluatorVersion, sampleLength, sampledRanges,
preparationMs, warmupMs, measuredMs, candidateIdsVisited,
candidateIdsEvaluated, medianCandidatesPerSecond, confidence,
availabilityOrFailureReason
```

Show preparation time separately from the measured candidate rate. Explain
that the check uses a small real search sample and that it does not consume a
server assignment. Present the backend, tested length, measured range count,
and confidence beside each estimate. Reuse a valid record during the page
session when the evaluator version, browser session, and selected worker
configuration match.

For completion estimates, use the campaign's full nine-nibble candidate
count divided by the selected backend's measured visited-candidates-per-second
rate, with clear “estimate” wording. The CPU length-six and GPU length-eight
rates are separate per-backend observations, not a precise cross-backend
comparison. Do not multiply rate by an unmeasured concurrency setting; if the
multicore WASM proposal is implemented, calibrate the configured worker pool
itself and record its worker count.

If a backend cannot be prepared or measured before its budget expires, show
its reason and keep other backend results available. If every measured
backend fails but WASM itself is available, keep the volunteer's participation
path open and allow an explicit retry; do not block participation solely on
calibration failure.

## Validation and performance plan

- Unit-test overall deadline accounting, per-backend budget allocation,
  cancellation, timeout cleanup, unavailable backends, preparation failure,
  warm-up failure, and low-confidence single-window results.
- Test that measured elapsed time starts after preparation and warm-up and
  includes search aggregation and GPU readback/completion work.
- Verify interval arithmetic, deterministic sample selection, exclusion of
  the canonical zero-leading region, disjoint windows, candidate caps, and
  no use of assigned campaign IDs.
- Differentially compare each bounded sample's summary with the existing
  canonical search for the same ranges and backend; require CPU/WebGPU parity
  on their shared length-six comparison sample.
- Test timer resolution and adaptive sizing with mocked fast and slow
  evaluators, including simulated mobile throughput, without waiting on actual
  hardware or wall-clock timeouts.
- In Playwright, verify a device check completes, displays preparation and
  measured rates separately, handles missing WebGPU, permits cancellation,
  and remains within the ten-second outer deadline under normal foreground
  execution.
- Benchmark supported desktop and mobile browsers with cold and warm sessions.
  Record browser/version, OS/device, power mode, backend, sample length and
  ranges, worker count, preparation, warm-up, measured sample times, candidate
  rates, total wall time, confidence, and foreground/background visibility.
- Report the distribution of total check time, including median and 95th
  percentile. If representative devices exceed ten seconds, reduce the
  preparation or sample budget and preserve a low-confidence result rather
  than weakening the deadline.

## Rollout

Keep the current check available behind a development comparison switch while
the bounded interval API is introduced. Compare its rates and result parity
against the new calibration on a fixed browser/device matrix. Enable the new
check after range parity and the ten-second Playwright deadline pass. Record
each dated hardware result separately from the exhaustive search benchmarks;
short calibration results are not substitutes for full campaign performance
measurements.
