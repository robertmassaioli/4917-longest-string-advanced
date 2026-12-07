# 020: Add multicore WASM and choose the fastest browser search backend

**Status:** Implemented locally; representative-device performance validation pending
**Created:** 2026-12-06

## Implementation record

- Added bounded multicore WASM execution with disjoint candidate chunks,
  worker-local evaluator instances, exact result aggregation, and in-memory
  completed-chunk retention across pause/resume in the current page session.
- Added a saved CPU worker selector (Auto or 1–8 workers). Auto uses
  `max(1, hardwareConcurrency - 2)` capped at eight, with one worker when the
  browser does not expose a usable logical-processor count.
- Updated the device speed test to compare single-worker WASM, the configured
  multicore WASM count when greater than one, and usable WebGPU. Each available
  phase measures 30 seconds after warm-up; Auto recommends the fastest measured
  backend regardless of WebGPU availability.
- Added unit coverage for worker-count selection, exact interval partitioning,
  result merging, speed-test recommendations, and Playwright coverage that
  evaluates and submits a real two-worker WASM assignment.
- Representative mobile-device throughput, thermal behavior, and battery cost
  still require measurement on physical devices.

## Accepted decisions

### Q1. Automatic CPU worker count — accepted recommendation B

Default Auto to `max(1, hardwareConcurrency - 2)` when the browser exposes a
positive logical-processor count; otherwise use one worker. This is a
conservative starting count, not a guarantee that two physical cores remain
idle. The volunteer can select any supported worker count explicitly or return
to Auto.

### Q2. Partial-range persistence — accepted recommendation A

Keep completed chunk summaries in memory for the current page session. Pause
and resume within that page preserves completed chunks; submit the server
assignment only after every subrange is complete. Do not persist client
checkpoints or submit partial coverage in this version. If the page closes,
the lease expires, or a worker failure cannot be recovered locally, leave the
assignment incomplete so the server may reissue it; some work may repeat.

## Summary

Evaluate an assigned nine-nibble candidate range with one of three backends:
WebGPU, single-worker WASM, or a bounded pool of Web Workers running the
existing single-worker WASM evaluator. Multicore WASM is available whenever
the browser supports the CPU worker path, including when WebGPU is present.
WebGPU support is a capability, not evidence that it is the fastest choice;
mobile devices in particular may run this workload faster on multicore CPU.

Each CPU worker owns an independent WASM instance and evaluates disjoint
candidate-ID subranges. The browser coordinator assigns chunks, aggregates
exact results, and reports progress for the original server assignment. Auto
selects from backends that pass capability checks using measured throughput
from the same device. Volunteers can choose a backend and CPU worker count
manually.

This adds multicore CPU throughput without requiring WASM shared memory,
`SharedArrayBuffer`, or cross-origin isolation. It does not change the
candidate domain, evaluator semantics, server assignment, or the rule that an
assignment is complete only after every candidate in it has been resolved.

## Goals

- Make single-worker WASM, multicore WASM, and usable WebGPU independently
  selectable; WebGPU availability must not hide or disable CPU modes.
- Let Auto recommend the fastest tested backend on the current device rather
  than preferring WebGPU by presence alone.
- Keep the default worker count conservative and let volunteers choose a
  different concurrency, including one worker.
- Partition every assigned candidate range into disjoint subranges that
  collectively cover the assignment exactly once.
- Preserve the single-worker evaluator's exact outcomes, winner set, and
  candidate ordering regardless of worker completion order.
- Keep the page responsive, bound worker count and in-flight result memory,
  and support pause, resume, and stop.
- Measure full assignment throughput and report the rate used by the existing
  nine-nibble completion-time estimate.

## Non-goals

- Changing the server's prefix selection, lease model, or nine-nibble
  candidate domain.
- Splitting one assignment between CPU workers and WebGPU simultaneously in
  the first version. A run uses one selected backend at a time; benchmark
  phases compare backends sequentially.
- Using WASM pthreads or shared linear memory.
- Claiming that the selected worker count equals the number of physical cores
  or that the browser guarantees CPU reservations.
- Changing server-side completeness verification or treating client-reported
  progress as accepted coverage.
- Making multicore CPU mode faster than WebGPU or native Metal on every device.

## Candidate range model

The server chooses the first seven nibbles for a candidate range. The client
iterates the final nine nibbles, so one server-assigned range contains
`16^9 = 68,719,476,736` candidate IDs. Represent the assigned suffix as a
half-open interval `[begin, end)` using the existing candidate-ID codec and
wire format. The full domain fits exactly in JavaScript's safe integer range
(`2^36 < 2^53`); nevertheless, use the shared checked range helpers rather
than duplicating endpoint arithmetic in UI code.

For worker count `W`, divide the remaining interval into bounded chunks. A
simple static partition would use `q = floor(count / W)` and distribute the
remainder to the first `count mod W` workers. However, candidate execution
cost varies, so the preferred scheduler is a shared chunk queue: workers ask
the browser coordinator for the next unclaimed chunk after completing their
current one. Each chunk is identified by `(assignment_id, chunk_id, begin,
count)` and covers `[begin, begin + count)`. Validate positive count and
`count <= end - begin` before scheduling.

Choose an initial chunk size from measured rate and a target chunk duration,
then adjust it within configured lower and upper bounds. Chunks should be
large enough to amortize messaging overhead and small enough to balance
unevenly expensive candidate programs and respond promptly to Pause or Stop.
Tune these bounds from benchmarks rather than assuming a fixed number is
optimal across devices.

The coordinator tracks each chunk as queued, running, completed, or failed.
It dispatches a chunk to at most one worker at a time. On completion, the
worker returns candidate totals, outcome counts, best score, and all candidate
IDs/programs tied at that score. The coordinator validates the response
against the chunk bounds, marks the chunk completed once, folds the result
into the assignment aggregate, and only then gives that worker another
chunk. A failed worker's current chunk returns to the local queue; it must not
be counted as complete.

The invariant at finalization is:

```text
completed candidate count == assigned candidate count
and every assigned candidate ID belongs to exactly one completed chunk
```

All numeric score and outcome semantics come from the same evaluator module as
the single-worker implementation. Ties are sorted by candidate ID before
submission so output remains deterministic when worker completion order
differs. Do not retain per-candidate outcomes after folding the chunk summary.

## Worker runtime and lifecycle

Build the WASM evaluator as a single-thread module. Each Web Worker loads the
same versioned module and creates its own evaluator instance. This avoids a
shared-memory requirement and preserves compatibility with the current
cross-origin-isolation setup. Worker count is bounded by a product-defined
maximum and by the candidate range's remaining chunk count; it is never
unbounded from a reported hardware value.

Automatic concurrency uses `navigator.hardwareConcurrency` as an advisory
logical-processor count and defaults to `max(1, N - 2)`. If the property is
missing, zero, or invalid, automatic mode starts one worker. Provide an
explicit **CPU workers** setting with **Auto** plus supported integer counts.
Persist the selection locally, but re-evaluate Auto on each new run so a
changed browser/device report is respected. Changing the worker count during
a run takes effect after current chunks finish; reducing it must not discard
in-flight results.

Lifecycle behavior:

1. Before assignment execution, resolve the backend selection. In Auto mode,
   use the latest valid device speed-test result; if none exists, start with
   single-worker WASM and offer a speed test. A manually selected backend takes
   precedence over the recommendation. Starting a WebGPU run does not prevent
   the volunteer from selecting CPU WASM or multicore WASM on the next run.
2. Load and initialize up to the bounded number of workers. Report startup
   and compilation separately from candidate throughput.
3. Assign distinct chunks from the browser-owned queue. Each worker handles
   one chunk at a time, with a fresh canonical machine state for every
   candidate.
4. On Pause, stop issuing chunks and let current candidates reach a safe
   boundary. Retain completed chunk summaries and any partially evaluated
   current chunk only for the page's lifetime; resume by requeueing that
   chunk's uncompleted IDs.
5. On Stop or assignment expiry, stop dispatch and cancel workers
   cooperatively. Mark unfinished chunks incomplete and never submit the
   assignment as complete.
6. On worker error or termination, retain already accepted chunk summaries,
   requeue its unfinished interval, and replace the worker only within the
   configured concurrency limit.
7. Submit the assignment result only when the exact coverage invariant holds.

The worker message protocol must be versioned and validate assignment ID,
chunk ID, range bounds, evaluator version, and result totals. Reject stale or
duplicate completion messages idempotently. Results are bounded by chunk
size, and only current best ties need to cross the worker boundary; avoid
collecting a full per-candidate result array in the main thread.

## User experience and resource control

Show the active backend, concurrency choice, and number of workers currently
running. Provide Auto, WebGPU (when usable), CPU WASM (one worker), and CPU WASM
(multiple workers) choices. Auto uses measured candidates per second for each
available backend and stores the recommendation for this device/browser; it
must not infer that WebGPU is faster from adapter availability. Provide a
one-worker option for low-impact background work and explicit higher
concurrency options for users who want more CPU throughput. In Auto worker
mode, explain that the browser's logical-processor estimate is used and that
one or two cores may remain available according to the browser report.

Pause, Resume, and Stop apply to the whole worker pool. Aggregate progress
from completed candidates plus safe progress within current chunks; label
in-flight progress as local and do not present it as server-accepted coverage.
Update candidates per second using a rolling window over completed work, while
also showing total assignment rate so short chunks and worker startup do not
mislead. Use the measured aggregate rate for the existing estimate of how
long a full nine-nibble range would take. Distinguish estimates made with
single-worker and multicore settings.

Browsers may throttle background tabs and may reduce `hardwareConcurrency`.
The UI must not promise that `N - 2` workers run at full speed or that exactly
two physical cores stay free. The volunteer's explicit count takes precedence
over Auto. If the browser is hidden or the device is under heavy load, the
client may reduce the default worker count only if that behavior is visible
and reflected in the rate estimate; it must not silently reinterpret an
explicit worker selection.

## Validation and performance plan

- Unit-test range partitioning at zero/one candidate, fewer candidates than
  workers, uneven division, exact division, adjacent chunks, and the final
  endpoint `16^9`; prove no gaps, overlaps, or out-of-range endpoints.
- Test worker-count selection for missing, invalid, one, two, and larger
  `hardwareConcurrency` values, plus explicit user settings and the maximum
  worker cap.
- Test backend selection with WebGPU both unavailable and available. With
  WebGPU available, verify that CPU single-worker and multicore choices remain
  enabled, and that Auto chooses whichever backend has the higher valid
  measured rate (including multicore WASM over WebGPU).
- Differentially compare one-worker WASM and worker-pool result fields for
  the same small exhaustive ranges, including all outcome totals, best score,
  tied winners, and deterministic candidate ordering.
- Inject slow chunks and out-of-order worker completion to verify dynamic
  balancing and aggregate determinism.
- Exercise pause/resume, stop, worker crashes, stale messages, duplicate
  messages, assignment expiry, and failures during chunk execution. Verify
  incomplete work is never reported as a completed assignment.
- Run browser integration tests with CPU mode in Playwright; use a real
  browser with WASM Worker support and collect console errors, result parity,
  memory behavior, and responsive UI interactions.
- Extend the device speed test to measure single-worker WASM, multicore WASM
  at the Auto worker count, and WebGPU when each backend is usable. Separate
  warmup from measured intervals, retain a throughput graph/result per backend,
  and persist the recommendation with the device configuration. If a backend
  is unavailable or fails its execution check, skip only that phase and still
  measure the other available options.
- Benchmark single-worker WASM, automatic multicore WASM, selected CPU worker
  counts, and WebGPU when usable on representative desktop and mobile devices.
  Use equivalent candidate workloads and exclude compilation/startup warmup
  from timed throughput. Run CPU and GPU phases independently, repeat them
  enough to reduce ordering and thermal bias, and retain per-backend throughput
  graphs/results. Record browser/OS, CPU/GPU model if available, exposed
  logical-processor count, worker count, WASM build, warmup, startup time,
  candidate count, wall time, median candidates/second, peak memory, and
  whether the tab was foregrounded.
- Verify that Auto recommends multicore CPU when its measured throughput beats
  WebGPU, even though WebGPU capability checks pass; verify the inverse on
  devices where WebGPU is faster. The user can always override Auto.
- Compare against the existing one-worker baseline on identical candidate
  ranges. Report speedup and responsiveness cost; do not use the local Metal
  result as a direct same-device browser comparison unless hardware and
  workload are matched.

## Rollout

Keep the existing one-worker backend available as a correctness oracle and
fallback. Ship multicore mode behind a CPU concurrency selector. After
differential tests and representative device benchmarks pass, make Auto choose
the fastest successfully measured backend (including multicore WASM when it
beats WebGPU). Keep one worker as the safe CPU fallback when worker creation,
WASM initialization, or CPU capability detection fails. If WebGPU fails its
real shader execution check, exclude it from Auto while retaining CPU modes.
Record backend and worker count with performance samples so the nine-nibble
completion estimate reflects the selected configuration.

Do not change server coverage accounting in this proposal. If a browser exits
before every subrange completes, the assignment remains incomplete under the
current protocol and can be reassigned. Persistent client checkpoints and
partial accepted coverage require a separate protocol proposal.
