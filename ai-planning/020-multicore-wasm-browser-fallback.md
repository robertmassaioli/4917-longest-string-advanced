# 020: Use multicore WASM when browser GPU search is unavailable

**Status:** Proposed
**Created:** 2026-12-06

## Open questions

### Q1. How many CPU workers should automatic mode start?

**Why it matters:** More workers can increase candidate throughput, but they
also compete with the browser, other applications, and the volunteer's
foreground work. `navigator.hardwareConcurrency` is an estimate of logical
processors exposed by the browser; it may be reduced, unavailable, or differ
from the number of physical cores.

**Worked example:** A browser reports eight logical processors. Using all
eight may maximize an isolated benchmark but make the machine unpleasant to
use. Reserving two gives six workers. A browser reporting two gives one worker
under the same rule.

**Options:**

- **A — Use every reported logical processor.** Maximize default throughput,
  with a higher risk of affecting interactive use and other workloads.
- **B — Reserve two logical processors.** Set the automatic count to
  `max(1, hardwareConcurrency - 2)`, with a safe fallback when the value is
  missing. This leaves some reported capacity for the operating system and
  interactive work, but it cannot guarantee two cores remain idle.
- **C — Start one worker automatically.** Preserve responsiveness and let the
  volunteer opt into more workers. This makes multicore acceleration less
  discoverable and can leave available CPU idle.

**Recommendation: B.** Use `max(1, reportedLogicalProcessors - 2)` when the
browser exposes a positive value; otherwise use one worker. Treat this as a
starting preference, not a promise about physical cores or reserved CPU time.
Always allow the volunteer to choose an explicit worker count from one through
the supported maximum, and allow returning to Auto.

### Q2. Should the client checkpoint partial subranges when a run is paused or
the page closes?

**Why it matters:** The current server assignment and completion semantics
are the unit of accepted coverage. Locally completed chunks could be retained
to avoid repeating work, but safely resuming them across reloads requires
durable browser storage, lease identity checks, expiry handling, and a protocol
for submitting partial progress.

**Worked example:** A client has completed 70% of its assigned nine-nibble
range when the browser closes. If it only submits complete assignments, the
server can reissue the whole range and some work is repeated. If partial
results count as accepted coverage, both server and client must prove which
non-overlapping subranges completed and prevent stale leases from claiming
them twice.

**Options:**

- **A — Keep partial results in memory and submit only a fully completed
  assignment.** Simple and compatible with current completion semantics;
  a restart may repeat the assignment.
- **B — Persist client checkpoints and add partial-range submission.** Saves
  completed work across restarts, but expands storage, protocol, lease, and
  recovery requirements.

**Recommendation: A for the first implementation.** Pause and resume within
the open page without losing completed subranges. On a page exit or worker
failure that cannot be recovered locally, do not report the whole assignment
complete. Keep durable checkpoints and partial server acknowledgements as a
separately scoped follow-up.

## Summary

When WebGPU is unavailable or the volunteer selects CPU mode, evaluate the
assigned nine-nibble candidate range with a bounded pool of Web Workers running
the existing single-worker WASM evaluator. Each worker owns an independent
WASM instance and evaluates disjoint candidate-ID subranges. The coordinator
in the browser assigns chunks, aggregates exact results, and reports progress
for the original server assignment.

This adds multicore CPU throughput without requiring WASM shared memory,
`SharedArrayBuffer`, or cross-origin isolation. It does not change the
candidate domain, evaluator semantics, server assignment, or the rule that an
assignment is complete only after every candidate in it has been resolved.

## Goals

- Use more than one CPU core for WASM search when the GPU backend is not
  selected or available.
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
- Running CPU workers alongside an active WebGPU search in the first version.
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

1. Before assignment execution, determine the backend and requested worker
   count. If WebGPU is active, leave the WASM pool stopped.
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
running. In Auto mode, explain that the browser's logical-processor estimate
is used and that one or two cores may remain available according to the
browser report. Provide a one-worker option for low-impact background work and
an explicit higher-concurrency option for users who want maximum CPU
throughput.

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
- Benchmark one worker and the automatic count, plus selected counts on
  representative desktop and mobile devices. Record browser/OS, CPU model if
  available, exposed logical-processor count, worker count, WASM build, warmup,
  startup time, candidate count, wall time, median candidates/second, peak
  memory, and whether the tab was foregrounded.
- Compare against the existing one-worker baseline on identical candidate
  ranges. Report speedup and responsiveness cost; do not use the local Metal
  result as a direct same-device browser comparison unless hardware and
  workload are matched.

## Rollout

Keep the existing one-worker backend available as a correctness oracle and
fallback. Ship multicore mode behind a CPU concurrency selector, defaulting
to Auto after differential tests and browser benchmarks pass. Keep one worker
as the safe fallback when worker creation, WASM initialization, or capability
detection fails. Record backend and worker count with performance samples so
the nine-nibble completion estimate reflects the selected configuration.

Do not change server coverage accounting in this proposal. If a browser exits
before every subrange completes, the assignment remains incomplete under the
current protocol and can be reassigned. Persistent client checkpoints and
partial accepted coverage require a separate protocol proposal.
