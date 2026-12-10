# Proposal 029: Efficient validation of client-submitted search results

**Status:** Proposed
**Created:** 2026-12-09

## Purpose

Define a fast, durable path for receiving and validating results from a browser
or other untrusted search client. The path must acknowledge valid uploads
quickly, reject malformed or stale claims cheaply, and reserve trusted compute
for checks that require execution. It must keep “the report is internally
consistent,” “the listed winners are real,” and “the interval was searched
completely” as distinct claims.

## Recommendation

Use two stages:

1. **Synchronous admission:** authenticate the submitter; validate the bounded
   payload, assignment, lease generation, evaluator revision, accounting, and
   winner manifest; then atomically persist an immutable receipt and its
   ingestion event. Return `202 Received` only after this durable write.
2. **Asynchronous verification:** ingest the receipt idempotently, replay every
   claimed winner with a trusted evaluator, and record verification evidence.
   Keep interval completeness assurance separate and `unselected` until the
   policy in Proposal 018, Q2, is accepted.

Keep the API path proportional to payload size, not the number of candidates
covered. Reuse a long-lived trusted evaluator and verify winners in bounded
batches. Do not run a full interval search in the HTTP request.

## Start with the result-validation logic

Make the pure validation boundary the first implementation slice. Most of it
already exists:

- `parseAssignedInterval` validates and canonicalizes the trusted assignment.
- `parseCanonicalUnitResult` validates a client result against that assignment
  and returns canonical result data.
- `prepareReceiptCommand` validates the submission ID, owner ID, and content
  hash, then returns the canonical command passed to a storage adapter.

Keep this boundary independent of databases, queues, HTTP events, and evaluator
execution. Its contract is:

```ts
prepareReceiptCommand(
  input: { submissionId: unknown; ownerId: unknown; assignment: unknown;
           result: unknown; contentHash: unknown },
  hash: (result: CanonicalUnitResult, assignment: AssignedInterval) => string,
): ReceiptCommand
```

The first work should review and harden this existing path against the
invariants below, with focused validation cases before changing persistence or
verification behavior. Invalid input must fail before `ReceiptStore.receive`
is called. The returned command must contain only normalized values, so every
storage adapter receives the same representation.

## Claims and states

| State or claim | What it establishes | What it does not establish |
| --- | --- | --- |
| `RECEIVED` | The authenticated owner submitted a bounded, canonical report for the live assignment, and the receipt is durable. | That the counts, scores, or winners are truthful. |
| `REPORTED` | The report agrees with the immutable job and its outcome counts exactly cover the assigned interval. | That the client actually evaluated every candidate. |
| `winnerReplay: validated` | A trusted evaluator independently confirmed every listed winner and score. | That the client listed every winner or found the interval maximum. |
| Assurance accepted by an explicit policy | The report passed the selected completeness check, such as full trusted recomputation or an accepted independent-replication policy. | Mathematical proof, unless the check itself is a sound proof system. |

No UI, leaderboard, coverage counter, or API response should collapse these
states into one generic “verified” label.

## Submission flow

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Results API
    participant D as Receipt store
    participant O as Outbox relay
    participant Q as Ingestion queue
    participant I as Ingestion worker
    participant V as Trusted verifier

    C->>A: bounded result, assignment, and content hash
    A->>A: authenticate, canonicalize, validate structure and lease
    A->>D: conditional transaction to submit lease, receipt, and outbox
    D-->>A: committed
    A-->>C: 202 Received (pending validation)
    D-->>O: stream hint or scheduled repair finds pending outbox row
    O->>Q: publish deterministic event, at least once
    Q->>I: submission reference
    I->>D: validate immutable job binding and record reported coverage and plan
    I->>V: bounded pages of winner claims
    V->>D: replay evidence and terminal claim states
```

## Synchronous admission checks

Perform these checks before committing a receipt. They are deterministic and
cheap compared with evaluating the assigned range.

1. **Authenticate and bound input.** Derive the owner from the verified
   session, never from request JSON. Enforce the body byte cap, allowed request
   keys, completion-unit limit, and winner-manifest limit before expensive
   parsing or allocation. Large manifests use an immutable, size-limited object
   reference with its length, version ID, and digest checked before receipt.
2. **Parse a strict canonical result.** Reject unknown fields, invalid
   protocol versions, non-canonical decimal strings, invalid lengths, invalid
   IDs, oversized values, and malformed object references. Hash the canonical
   result fields in a fixed order; exclude server-maintained validation state.
3. **Bind to server-owned assignment data.** Read the job and require exact
   equality for run, campaign, job, length, interval, lease generation,
   semantics revision, and evaluator build. Require the current lease token or
   its server-side hash to match. A client-supplied assignment is a claim to
   compare, never the authority for accepting work.
4. **Check interval accounting.** Require the reported interval to equal the
   assigned half-open interval. Parse counts as arbitrary-precision integers,
   reject nonzero errors for completed work, and require
   `halted + cycled + pruned + errors == endId - startId` exactly. Never use
   JavaScript floating-point numbers for candidate IDs, counts, or endpoints.
5. **Check the winner manifest.** Require each winner ID to be inside the
   assigned interval, each score to equal `bestScore`, and IDs to be unique.
   Sort the canonical result by candidate ID for deterministic hashing and
   storage. Require an empty winner list exactly when `bestScore` is null, and
   reject a winner count greater than `halted`. These checks establish
   consistency only; they do not prove execution.
6. **Make retries deterministic.** A repeated `submissionId` with the same
   canonical content hash returns the original receipt. Reuse of that ID with
   a different hash is a conflict. A stale generation or already-submitted
   lease cannot create a second receipt.

Then use one conditional database transaction to transition the assigned job
from `LEASED` to `SUBMITTED`, update run reservation counters, write the
immutable receipt, and write the deterministic ingestion outbox row. The
transaction is the admission boundary: if it fails, none of these effects is
accepted. Do not send directly to a queue between separate database writes.

## Asynchronous verification

### Ingestion

The ingestion worker consumes an outbox event at least once. It rereads the
immutable receipt and submitted job, checks their binding and content hash,
then atomically marks the receipt reported, records the exact interval and
counts, creates a verification plan, decrements pending-ingestion work once,
and writes the next durable notification. Duplicate messages return the
already committed result without double-counting.

Treat queue payloads as references to durable data. Keep winner arrays and
checkpoints out of queue messages. Page large manifests with a stable cursor;
bound page size and per-invocation work so retries and Lambda execution time
remain predictable.

### Winner replay

Replay every submitted winner using a trusted evaluator pinned to the
assignment's `semanticsRevision`. Start from the canonical initial machine
state; do not trust a client's execution checkpoint. For each claimed winner,
require the trusted run to halt and return the exact claimed score. Mark the
claim validated or rejected, and mark the submission's winner replay complete
only after every claim has a terminal result.

Deduplicate replay work by a stable key derived from evaluator semantics,
program length, candidate ID, and expected score. Multiple submissions that
claim the same candidate can share one trusted execution while retaining
separate evidence links to their receipts. Keep source client build IDs as
diagnostic metadata; they do not select the trusted evaluator.

### Completeness assurance

Winner replay checks only candidates the client reported. It cannot detect a
stronger omitted candidate or a false “no winners” report. Do not mark an
interval's maximum as independently verified from winner replay alone.

Keep the current assurance state `unselected` until Proposal 018, Q2 chooses a
policy. Candidate policies already described there include independent
interval recomputation, volunteer replication, and adaptive replication with
trusted audits. If the product requires a strict exhaustive claim, require a
trusted full-interval computation or a separately validated proof scheme.
Sampling and reputation can reduce expected fraud; they do not prove
completeness.

## Throughput and resource efficiency

- Initialize the trusted evaluator once per long-lived worker process. Do not
  load or instantiate a Wasm module or native evaluator per candidate.
- Replay winner IDs in bounded batches through one worker request. Reuse input
  and output buffers. If using Node/Wasm, keep one module instance per worker
  and add a batch ABI only if measurement shows per-call overhead matters.
- Use a bounded worker pool sized to the trusted CPU budget. Queue overflow
  increases pending-validation time or slows new lease issuance; it must not
  silently weaken validation.
- Keep full interval audits on a separate queue and concurrency budget from
  API admission, receipt ingestion, and winner replay.
- Measure API latency and payload bytes separately from verifier throughput.
  Track pending receipt count, oldest pending age, winners replayed per second,
  cache hit rate, audit backlog, rejection reason, and evaluator version.
- Set body, manifest, page, queue-age, and worker-concurrency limits from
  measured service capacity. Return an explicit retryable overload response
  before receipt acceptance; after durable acceptance, preserve the receipt
  and expose its pending state.

Batching lowers runtime boundary overhead, but candidate execution cost and
replay backlog dominate once batches are large. Benchmark the actual evaluator
and typical winner-list sizes before adding a second runtime or a more complex
batch protocol.

## Failure and recovery behavior

| Failure | Result |
| --- | --- |
| Invalid shape, hash, interval, or accounting | Reject before receipt; return a client error with a stable reason. |
| Stale lease, wrong generation, or conflicting duplicate ID | Reject as a conflict; do not decrement or reserve counters. |
| Database or object-store failure before receipt transaction commits | Return retryable failure. The client retries the same submission ID and bytes. |
| API response lost after transaction commit | Client retries; server returns the existing receipt for the matching hash. |
| Duplicate queue delivery or verifier retry | Idempotent state transitions and deterministic replay IDs prevent duplicate effects. |
| Trusted evaluator infrastructure failure | Keep verification pending and retry from the last trusted checkpoint. Never convert infrastructure failure into a candidate error or rejection. |
| Verification queue exceeds its budget | Keep accepted work durable and pending; apply backpressure to future work. |

## Rollout

1. Review and harden the pure validation path in `shared/domain.ts` and
   `coordinator/core/receipt-store.ts`; establish its canonical input/output
   contract before adding storage or evaluator behavior.
2. Ensure all admission invariants run before the receipt transaction, including
   current job/lease binding and manifest size enforcement.
3. Keep receipt creation and outbox publication atomic and idempotent.
4. Make the ingestion and winner-plan workers explicitly page-bounded and
   observable; reuse evaluator workers and deduplicate replay jobs.
5. Expose `Received`, `Reported`, winner replay, and assurance states
   separately in run status and the browser.
6. Select completeness policy and capacity limits separately; do not infer
   either from successful winner replay.

## Acceptance criteria

- A well-formed submission receives a durable `202 Received` without running
  candidate-range verification in the HTTP request.
- Malformed, oversized, stale, or conflicting submissions leave lease and run
  counters unchanged.
- Repeating an identical submission is idempotent; changing content under the
  same ID is rejected.
- Outcome counts exactly cover the assigned interval, and all submitted
  winners are unique, in range, and consistent with `bestScore`.
- Every claimed winner is replayed by the pinned trusted evaluator before its
  claim is marked validated.
- Winner replay alone never marks interval completeness accepted.
- Duplicate deliveries, retries, and worker restarts do not double-count
  coverage or lose durable verification work.
- Verification backlog remains bounded by explicit concurrency and admission
  controls, and overload does not downgrade the assurance policy.

## Repository context

This proposal builds on the canonical result model in `shared/domain.ts`, the
receipt boundary in `coordinator/core/receipt-store.ts`, the AWS receipt
transaction in `web/aws/dynamo-receipt-store.ts`, and the receipt/ingestion
pipeline described in Proposal 018. Proposal 018, Q2 remains the decision
point for omitted-winner detection and completeness assurance.
