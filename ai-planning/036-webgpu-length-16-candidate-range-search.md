# 036: WebGPU search for length-16 campaign ranges

**Status:** In progress
**Created:** 2026-12-11

## Implementation progress

- [x] Add a length-16 batched WebGPU kernel with split 64-bit candidate IDs.
- [x] Validate that assigned intervals stay inside one seven-nibble prefix,
  including the exclusive `2^64` endpoint.
- [x] Use exact WASM continuation for GPU-budget-exhausted candidates and keep
  bounded batch buffers.
- [x] Calibrate the length-16 assigned-range path and label its sample length.
- [x] Add GPU/WASM differential coverage for high IDs, low-word carry, fallback,
  and the final domain endpoint.
- [x] Add a repeatable CPU/WebGPU benchmark with configurable prefix, size, and
  GPU budget; report GPU and fallback counts separately.
- [x] Send a ten-second heartbeat during long GPU batches and WASM fallback
  processing, and show the active phase in the live-run progress card.
- [ ] Add a signed-in browser journey that obtains a real length-16 lease,
  reports progress, submits the receipt, and verifies server acceptance.
- [ ] Extend length-16 tests to cover pause/stop, device/readback failure, and
  multi-batch aggregate ties and winner IDs.

The focused WebGPU differential test and the browser controller suite pass.
The remaining items cover the real campaign integration and lifecycle/error
paths that are not exercised by the bounded evaluator benchmark.

## Goal

Let a browser volunteer search the length-16 campaign work assigned by the
server using WebGPU. Each campaign candidate starts with the same seven-nibble
prefix; the remaining nine nibbles vary across the assigned candidate range.
The GPU must process that range in parallel batches, report exact results, and
remain interchangeable with the existing WASM CPU evaluator.

The server remains responsible for allocation and validation. The client does
not choose a prefix, expand its lease, or report candidates outside the
assigned half-open interval.

## Current gap

The browser's assigned-work GPU path in
`web/browser/evaluator-worker.js` rejects lengths above eight and evaluates
one candidate per dispatch. Separately, `solver-search.wgsl` can search a
parallel batch, but its candidate ID and start ID are `u32`; that representation
cannot cover the 64-bit length-16 candidate space. Device calibration also
caps its GPU search length at eight, so it does not measure the campaign path
this proposal adds.

The C Metal search already demonstrates the required shape: it decodes
64-bit candidate IDs, evaluates independent candidates in batches, and reduces
per-candidate outcomes. The browser implementation should adopt that batch
model while keeping the canonical browser evaluator's result semantics.

## Candidate and range representation

Treat the first seven nibbles as the campaign prefix and the final nine as the
search suffix. A complete prefix domain is:

```text
prefix_id = the seven-nibble prefix interpreted as an integer
suffix_count = 16^9 = 68,719,476,736
prefix_start = prefix_id * suffix_count
prefix_end = prefix_start + suffix_count
```

The server continues to lease bounded subranges of that domain. Each assigned
work item carries the campaign prefix and a half-open candidate interval
`[startId, endId)`, where the interval must be contained in the prefix's
domain. Candidate IDs remain decimal strings at the JSON boundary and use a
pair of `u32` words internally. This avoids JavaScript precision loss and
works with WGSL implementations that do not have native 64-bit integers. The
exclusive endpoint `2^64` must be representable as a sentinel pair; this is
needed for the final prefix's upper boundary.

For every candidate, decode the 64-bit ID into exactly 16 nibbles in the
canonical order used by the WASM and C implementations. The decoded upper
seven nibbles must equal the leased prefix. The shader may construct those
seven cells from the provided prefix and decode only the nine suffix cells,
but this is an optimization, not a different candidate encoding.

## Proposed implementation

### 1. Add a batched assigned-range WebGPU evaluator

Replace the single-candidate dispatch in `solveAssignedUnitGpu()` with a
length-16 range evaluator based on the parallel `solver-search.wgsl` kernel.
Keep one invocation per candidate and many candidates per dispatch. Parameters
should include split `start_id`, `count`, prefix, length, and the per-candidate
GPU instruction budget. Each invocation adds its `u32` batch index to the
64-bit start pair with carry, decodes a candidate, and simulates it.

Use bounded batches sized for device limits and responsive progress. Do not
allocate storage proportional to the entire nine-nibble suffix. Reuse GPU
buffers and a bounded readback pool across batches. Honor pause, stop, worker
termination, device loss, and mapping timeouts between dispatches.

### 2. Preserve exact canonical outcomes

WebGPU may classify a candidate as halted or cyclic only when it has proved
that result. A candidate that reaches its GPU instruction budget is unresolved
and must go through the exact WASM CPU evaluator. GPU results, fallback results,
candidate pruning, winner aggregation, and errors must produce the same
per-candidate semantics as CPU evaluation.

The batch result should include aggregate counts and winning candidate IDs,
plus the unresolved candidate IDs required for exact completion. Define an
explicit memory bound for that unresolved list. If a batch can exceed the
bound, split it further or use a multi-pass compaction buffer; never silently
drop unresolved candidates. Do not emit a completed range receipt until every
candidate in the lease has an exact terminal outcome and the result summary
matches the assigned interval.

### 3. Validate the assignment before dispatch

Before GPU work begins, validate the 16-nibble length, canonical prefix,
integer interval bounds, non-empty range, and containment in the prefix domain.
Use shared range helpers for prefix-to-ID conversion and endpoint checks.
Reject malformed assignments before allocating large GPU buffers. Preserve
the server's lease and generation checks; GPU support does not change the
submission protocol or authorize work outside the lease.

### 4. Calibrate the actual campaign path

Update device detection to measure the same batched length-16 evaluator used
for assigned work. The calibration should process a bounded, deterministic
sample of candidates within a short wall-clock budget, including representative
prefix and suffix values. Measure steady-state batch throughput separately
from adapter, shader compilation, warm-up, and buffer setup. Store the
measurement with a kernel/version identifier so stale length-8 measurements
cannot be used to estimate this path.

Use that measured rate for assignment-size and completion-time estimates.
Show the tested program length and sample quality. If the browser cannot
compile or run the length-16 kernel, use the exact WASM fallback and report that
GPU search is unavailable for this campaign. Do not select WebGPU based only
on a short single-candidate capability check.

### 5. Report progress during long ranges

Return progress updates at most once every ten seconds while a range is
running, plus a final update when it completes. Each update includes candidates
evaluated, candidates resolved on GPU, candidates sent to CPU fallback,
candidates remaining, observed throughput, and estimated completion time. The
worker yields to pause and stop messages on a short time budget independently
of the reporting interval. Progress is advisory; the final receipt is
authoritative.

## Web sequence

```mermaid
sequenceDiagram
    participant Browser as Volunteer browser
    participant Worker as Evaluator worker
    participant GPU as WebGPU compute device
    participant WASM as Exact WASM evaluator
    participant Server as Campaign server

    Browser->>Server: Request next assigned range
    Server-->>Browser: Lease: prefix (7 nibbles), [startId, endId), generation
    Browser->>Worker: Evaluate leased length-16 interval
    Worker->>Worker: Validate prefix, bounds, and lease interval
    loop Bounded batches until endId
        Worker->>GPU: Dispatch candidate IDs with split 64-bit start and count
        GPU-->>Worker: Exact outcomes, winners, unresolved candidate IDs
        opt Unresolved candidates remain
            Worker->>WASM: Complete candidates with canonical exact evaluator
            WASM-->>Worker: Exact terminal outcomes
        end
        Worker-->>Browser: Progress, throughput, and completion estimate
    end
    Worker-->>Browser: Complete exact result summary for leased interval
    Browser->>Server: Submit summary with lease generation and interval
    Server->>Server: Validate lease, range, and reported result evidence
    Server-->>Browser: Accepted, rejected, or further validation required
```

## Correctness and test plan

The implementation should add tests for:

- 64-bit candidate ID split/add/join at low-word carry boundaries, the first
  and last IDs of a prefix domain, and the `2^64` exclusive endpoint.
- Decoding the same candidate into the same 16 nibbles in WGSL, WASM, and C,
  including all-zero suffixes and suffixes containing `F` nibbles.
- Rejecting intervals outside the assigned prefix, empty or reversed
  intervals, out-of-domain endpoints, and wrong program lengths.
- Differentially comparing GPU plus exact fallback to canonical WASM outcomes
  for bounded length-16 intervals with varied prefixes, forced small GPU
  budgets, and cases covering halt, cycle, output, loads/stores, self-modifying
  code, and wrapped operands.
- Aggregating counts, score maxima, ties, and winner IDs identically across
  batch boundaries and across GPU/CPU completion paths.
- Cancellation, pause/resume, device loss, readback failure, and retry without
  skipping or duplicating candidates in the final submitted interval.
- An end-to-end browser flow that signs in, requests a length-16 campaign
  assignment, runs the WebGPU path, observes progress, and submits a receipt
  accepted for exactly that lease.

Compare representative bounded ranges against the C Metal implementation
where available. Keep WASM as the portable oracle so browser CI does not
require Metal or a physical GPU. Tests should force the CPU fallback path and
verify that budget changes affect performance only, never the completed
result.

## Acceptance criteria

- A valid length-16 assignment with a seven-nibble prefix is processed across
  its entire leased interval using parallel WebGPU batches when supported.
- The browser never converts a 64-bit candidate ID to an imprecise JavaScript
  `Number`, dispatches candidates outside the interval, or allocates memory for
  the full suffix space.
- Every GPU-budget-exhausted candidate receives exact WASM completion before
  the interval is reported complete.
- CPU, WebGPU-plus-fallback, and C reference outcomes agree on all differential
  fixtures and bounded test intervals.
- Device calibration measures the length-16 batched path and cannot report a
  stale length-8 rate as length-16 throughput.
- A volunteer sees regular progress and an updated completion estimate while
  the interval runs; pause and stop take effect between bounded batches.
- The server receives the existing leased range and generation unchanged and
  accepts only a complete, valid result for that lease.

## Risks and limits

- WebGPU adapters vary in shader limits, dispatch throughput, memory budget,
  and availability. Batch sizing and unresolved-result compaction must be
  bounded and device-aware.
- Exact CPU fallback can dominate if many candidates exceed the GPU budget.
  The calibration should report measured fallback frequency as well as GPU
  throughput; increasing the GPU budget is a measured tradeoff, not a
  correctness shortcut.
- A full nine-nibble suffix contains more than 68 billion candidates. A
  volunteer normally receives only a server-sized subrange; completing the
  entire suffix on one browser is not implied by GPU support.
- Numerical score and candidate-ID reductions must remain exact across shader
  and JavaScript code. Avoid floating-point reductions for counts, IDs, and
  output lengths.

## Decisions requested

1. Accept the split-`u32` 64-bit ID representation, including a dedicated
   endpoint sentinel for `2^64`.
2. Accept batched WebGPU evaluation with exact WASM completion for candidates
   that exceed the per-candidate GPU budget.
3. Accept recalibrating and labeling device throughput specifically for the
   length-16 assigned-range kernel before automatic backend selection.
