# 029: Candidate-range validation state machine

## Open questions

### Q1. What counts as two results agreeing?

**Why it matters:** The system must compare replay results consistently across workers and evaluator versions. A loose comparison could accept different outputs; an exact byte comparison could reject equivalent results whose serialization order differs.

**Worked example:** Two workers process the same range and report the same best candidate and score, but order their auxiliary interval summaries differently. If the server compares raw JSON, the results disagree even though their canonical findings match.

**Options:**

- **A — Compare a canonical result under the same evaluator version:** Normalize the complete accepted result, including the winning candidate, score, and range accounting fields, then compare canonical forms. This is deterministic and supports retry-safe decisions, but requires a versioned canonicalization contract.
- **B — Compare only the winning candidate and score:** Easier to implement, but can miss discrepancies in coverage or accounting evidence.
- **C — Let an operator decide whether two results are equivalent:** Flexible for edge cases, but slows routine acceptance and makes automatic credit harder to explain.

**Recommendation: A — Compare a canonical result under the same evaluator version.** Agreement should cover all fields that establish correct range processing, not only the reported winner. The canonicalization rule must be versioned and shared by all validators.

### Q2. How should repeated expired assignments be bounded?

**Why it matters:** An expired assignment should be cleared and its durable queue job made available immediately. A new assignment may go to a different person or to the same person if they request it next. A replay that disappears must not strand the range, but unlimited expiries can consume work and leave a range cycling forever.

**Worked example:** The first replay lease expires without a submission. A third account receives the replacement as agreed. That account also disappears, and subsequent accounts do the same. Without a cap or escalation rule, the range has no bounded path to a terminal outcome.

**Options:**

- **A — Return the range to the available pool after each expiry, without a retry counter:** Keeps expiry recovery simple and allows any account to take the work, but has no bound on assignment churn.
- **B — Return it to the pool and escalate after a fixed number of expiries:** Allows the same account to take it again while bounding repeated non-submissions, but requires a threshold and a review path.
- **C — Retain an expiry counter and assign only to a different account each time:** Avoids repeated assignment to the same account, but can unnecessarily exclude a willing contributor who is available again.

**Recommendation: B — Return it to the pool and escalate after a fixed number of expiries.** Keep the same queue job and clear its expired assignment; do not exclude the previous account from a later primary assignment. Keep the agreed replay behavior that an expired replay assignment is cleared and the queued replay is offered to a third distinct account. Expired assignments do not count as validation results. Choose the expiry limit based on lease duration and observed completion rates.

### Q3. What happens if three completed validation results produce no two-result agreement?

**Why it matters:** Majority agreement handles one bad result, but it does not identify the correct result if all three disagree or fewer than two pass. Credit and campaign progress need a defined terminal outcome.

**Worked example:** The first two workers disagree and the third worker returns a result that matches neither. Automatically choosing one would reward a result without independent agreement.

**Options:**

- **A — Mark the range `needs_review` and withhold credit:** Preserves the trust threshold and bounds automatic work, but needs a review process before the campaign can treat the range as resolved.
- **B — Automatically assign more validators until a majority appears:** Can resolve more cases without operators, but creates unbounded work and allows a coordinated majority to dominate.
- **C — Accept the earliest passing result:** Keeps progress moving, but discards the purpose of independent validation when results disagree.

**Recommendation: A — Mark the range `needs_review` and withhold credit.** Do not declare the range complete or award contribution until review resolves the discrepancy. The review process and its authorized decision-makers remain to be designed.

### Q4. How should contribution credit be allocated when two jobs are accepted?

**Why it matters:** The validation policy may accept two workers' jobs for one candidate range. The account aggregate needs a stable rule that cannot double-credit retries or silently favor one worker.

**Worked example:** Two distinct accounts independently process the same range and their results agree. The acceptance transaction must decide whether to credit both accounts for their completed work or treat the range as one contribution unit.

**Options:**

- **A — Credit each accepted job once:** Recognizes both workers' completed processing and fits per-job contribution records, but awards more total credit for verified ranges than for single-worker work.
- **B — Credit only the first job; treat the replay as verification overhead:** Keeps total range credit constant, but gives no contribution credit to the second worker even though they processed the range.
- **C — Split one range credit between accepted jobs:** Keeps total credit constant while recognizing both, but needs a weighting and rounding rule.

**Recommendation: A — Credit each accepted job once.** Store each applied amount and current credited state on that job, and update the account aggregate atomically with the acceptance decision. This matches the existing Q5 recommendation; the increased aggregate credit for redundantly processed work is the cost of recognizing both accepted jobs.

### Q5. How long should raw evidence remain after the range reaches an outcome?

**Why it matters:** Cleanup must leave enough evidence to explain credit, winner provenance, review outcomes, and any permitted correction, while avoiding indefinite storage of full receipts.

**Worked example:** A range reaches two-of-three agreement and is credited. A later integrity concern arises after raw receipts have been deleted. A compact summary may prove which jobs were accepted but may not contain enough detail to investigate the concern.

**Options:**

- **A — Keep raw receipts for a fixed review window, then retain compact decision evidence:** Supports time-bounded investigations and predictable storage, but requires selecting and publishing the window.
- **B — Delete raw receipts as soon as adjudication and ingestion finish:** Minimizes storage, but limits later investigation to compact evidence.
- **C — Retain all raw receipts indefinitely:** Maximizes audit detail, but database usage grows with completed work.

**Recommendation: A — Keep raw receipts for a fixed review window, then retain compact decision evidence.** Choose the window before implementation. Never delete evidence while it is needed by replay, tie-break, review, or an in-flight credit update.

### Q6. Should the server decide the next validation action when it accepts a submission?

**Why it matters:** A fixed retry chain can create unnecessary jobs, especially when a verifier is already active or the submitting account is trusted. The submission transaction can inspect the latest range state and choose only the work still needed, but it must handle simultaneous submissions without issuing duplicate verifiers.

**Worked example:** Two workers are already processing range R in parallel. Worker A submits first. If the server always creates a retry, it may assign a third job even though worker B is already available to verify the range. If it checks active attempts and trust status at submission acceptance, it can wait for B instead.

**Options:**

- **A — Pre-create the full set of verifier jobs when the range is assigned:** Makes the required work visible immediately, but can waste assignments when a job expires or a trusted submission does not need routine replay.
- **B — Decide transactionally when each submission is accepted:** Record the submission outcome, inspect the trust snapshot, active jobs, and other accepted results, then create only the next needed job. This avoids most speculative work but requires concurrency-safe range updates.
- **C — Let a periodic scheduler infer what work is missing:** Keeps submission handling small, but adds delay and another recovery process that must avoid duplicate jobs.

**Recommendation: B — Decide transactionally when each submission is accepted.** Treat expiry recovery, independent replay, and disagreement tie-break as separate actions. A submission acceptance should not create a duplicate action if equivalent work is already active or the assignment's trust snapshot waives routine replay.

### Q7. How many active attempts may run for the same candidate range?

**Why it matters:** Parallel work can reduce waiting after a slow or uncertain result, but too many active attempts waste solver capacity and create more results to adjudicate.

**Worked example:** A range has one valid submission and one replay already active. If a second concurrent submission handler also schedules a replay without checking the active-job set, both handlers may create extra assignments.

**Options:**

- **A — Permit at most one active job per range role:** Allows a primary, replay, and tie-break to overlap when their roles differ, while preventing duplicate assignments for one role. Requires a transactional uniqueness rule.
- **B — Permit a configurable number of active jobs per range:** Can accelerate validation but needs a policy for reconciling many results and can spend substantial capacity on one range.
- **C — Never overlap jobs for one range:** Simplifies ownership and result ordering, but increases latency when a worker is slow and discards useful parallelism.

**Recommendation: A — Permit at most one active job per range role.** It allows parallel processing across primary/replay roles, prevents duplicate replay assignments, and gives submission handling a clear check before it schedules the next step.

### Q8. What should happen to an independent job already active when a trusted result is accepted?

**Why it matters:** A trusted submission may waive routine replay, but a replay might already be running because the range was assigned in parallel or the other submission arrived first. The system needs to decide whether that work remains required, is canceled, or can still contribute evidence.

**Worked example:** A trusted worker submits a valid result while a replay job for the same range is still assigned to another account. If the server accepts the trusted result immediately, the replay may finish after the range is closed. If the server waits for it, trusted status has not avoided the replay delay.

**Options:**

- **A — Cancel any unsubmitted verifier and ignore any later result:** Lets a trusted result finish without routine replay, but may discard work already in progress.
- **B — Let already-active verification finish, but create no additional jobs:** Preserves work already underway and may provide extra evidence, but the trusted path can still wait if the result is required before closing.
- **C — Always wait for all active verifiers before accepting:** Uses all already-assigned work, but makes trusted treatment dependent on the slowest active job.

**Recommendation: B — Let existing work finish, but do not create additional verification jobs.** A trusted result should not spawn a retry; work already assigned should not be silently deleted. Decide whether its outcome can overturn or merely annotate the trusted acceptance before implementation, and fence any result arriving after the range is terminal.

## Decision inputs and scope

- The user wants a standalone proposal that maps the job states and examines what can happen at each phase.
- The user wants expired work to remain queued for reassignment with a fresh expiry. Any account, including the same account, may receive the next primary assignment. A result submitted after the old lease expires is rejected and treated as no submission. Replay replacements still use a distinct third account to preserve independent verification.
- The user agrees that when a replay assignment expires before submission, the assignment should be cleared and the same queued replay offered to a third distinct account. An expired assignment is not a failed validation result and does not count toward agreement.
- The user wants assignments made to trusted accounts marked as trusted so an accepted trusted submission does not automatically trigger routine verification. Expiry still makes the range available because no submission was received.
- The user is open to attempts running in parallel and suggests deciding the next action when a submission is accepted; the exact submission decision, concurrency limit, and already-active trusted-path behavior remain open under Q6–Q8.
- The current Q5/Q7 text in [027 database structure improvements](027-database-structure-improvements.md) records the starting policy: two matching independent results can be accepted; after disagreement, one more completed validation result is used for two-of-three agreement; unresolved disagreement receives no credit and goes to review. This proposal expands that policy and makes related choices reviewable; its recommendations are not implementation or additional user-approved decisions.
- This proposal covers candidate-range work assignment, validation, adjudication, contribution credit, and cleanup. It does not define account sign-in, candidate-range generation, campaign eligibility, the database migration, or the details of an operator review tool.

## Summary

Define durable queue-job, assignment-lease, and candidate-range states separately. The queue job represents work for a range and role; it remains in the queue across expiry. Each assignment lease identifies the worker, trust snapshot, generation, and expiry. On expiry, clear the lease and return the same job to `queued`; assign it later with a fresh expiry and higher generation. Reject late submissions against the expired generation as no submission. A new primary lease may go to the same account. At submission acceptance, the server checks trust, accepted results, and active jobs before deciding whether more work is needed.

## State model

### Individual job states

| State | Meaning | Allowed next states |
| --- | --- | --- |
| `queued` | Durable work for one candidate range and role is waiting for an assignment. This queue job remains when an assignment expires. | `assigned`, `cancelled` |
| `assigned` | A worker account has the current lease for the range. Store the lease generation, expiry, and a snapshot of whether the account was trusted when assigned, plus the trust-policy version. | `submitted`, `cancelled`, or `queued` on lease expiry |
| `submitted` | A result was received and made immutable for validation. | `validating` |
| `validating` | The server checks format, ownership, lease generation, evaluator version, range accounting, and result constraints. | `passed`, `failed` |
| `passed` | This job's result passed its own validation. It is a valid vote, but not yet accepted or credited. | `accepted`, `rejected`, `cleanup_eligible` after adjudication |
| `failed` | The submitted result failed an individual validation check. It cannot receive credit. | `rejected`, `cleanup_eligible` after range adjudication |
| `accepted` | The range decision selected this passing job as part of the agreed result. Its contribution is applied once. | `cleanup_eligible` |
| `rejected` | The job failed validation, was an outlier, or was not selected by the terminal range decision. It receives no credit. | `cleanup_eligible` |
| `cancelled` | The assignment was withdrawn before a valid result could be submitted, for example because the campaign was stopped. | `cleanup_eligible` when no late submission can be accepted |
| `cleanup_eligible` | No pending validation, range decision, credit write, review, or other dependent operation needs its raw operational data. | `cleaned` |
| `cleaned` | Bulky operational payloads are removed; compact state and required provenance remain. | Terminal |

Expiry ends an assignment lease, not the durable queue job: when a lease expires without a submission, clear its worker/expiry fields and move the same job back to `queued`. The next assignment gets a fresh expiry and a strictly higher lease generation. A late submission carrying the expired generation is rejected as no submission even if the same queue job has already been reassigned. Where distinct-account replay rules require it, retain only the compact account/generation assignment history needed to enforce them; bulky payloads are not retained. A duplicate submission for a live generation is idempotent and cannot change its terminal outcome.

### Candidate-range states

| State | Meaning | Typical next state |
| --- | --- | --- |
| `primary_available` | The durable primary job is queued with no active lease. | `primary_assigned` |
| `primary_assigned` | The primary queue job has an active worker lease. | `awaiting_primary_result` or `primary_available` |
| `awaiting_primary_result` | The current primary lease is active but has not passed validation. | `awaiting_replay`, `primary_available`, or review |
| `awaiting_replay` | A first job passed; an independent replay is required. | `replay_assigned` |
| `replay_available` | The durable replay job is queued with no active lease, including after expiry. | `replay_assigned` |
| `replay_assigned` | The replay lease is active on a distinct account. | `pair_validation` or `replay_available` |
| `pair_validation` | Two submitted results are being compared under the same evaluator version. | `accepted` or `tie_break_assigned` |
| `tie_break_assigned` | A third distinct account is validating the range after pair disagreement/failure. | `adjudicating_three_results`, or remain pending after expiry/reassignment |
| `adjudicating_three_results` | The completed validation results are compared. | `accepted` or `needs_review` |
| `accepted` | Two independent passing results agree and have been credited. | `cleanup_pending` |
| `needs_review` | No two-of-three agreement was reached. No credit is applied pending review. | `accepted`, `rejected`, or `cleanup_pending` after review |
| `rejected` | Review resolved the range as invalid or not creditable. | `cleanup_pending` |
| `cleanup_pending` | Range outcome is settled and raw payload retention/dependency conditions are being checked. | `cleaned` |
| `cleaned` | Raw job payloads are removed and compact range history remains. | Terminal |

The exact persisted status names are a schema choice; these names describe the intended distinctions, not a required column layout. The queue job and lease are distinct concepts even if a first implementation stores some fields together. A trusted flag is captured per lease, not read retroactively at submission time, so a later trust change cannot silently change the assurance path for an in-flight job.

## Flowcharts

The earlier single chart mixed assignment expiry, validation, replay, tie-break, and cleanup in one graph. Mermaid routed its feedback edges across the diagram, making the reading order hard to follow. These smaller top-to-bottom charts separate those phases. Each shows one expiry; if a replacement lease also expires, repeat the same clear-and-reassign rule. Q2 defines when repeated expiries move to review.

### Assignment and expiry

```mermaid
flowchart TB
    A([Candidate-range work is queued]) --> B[Assign a worker lease<br/>generation n, expiry Tn]
    B --> C{Submission arrives<br/>before Tn?}
    C -- Yes --> D[Pass on-time submission<br/>to validation]
    C -- No --> E[Clear expired lease<br/>keep the same queue job]
    E -->|Always: requeue the work| F[Reassign that job<br/>with a fresh expiry and generation n+1]
    E -->|Only if generation n later submits| G[Reject that stale result<br/>as no submission]
    F --> H[Pass generation n+1 submission<br/>to validation]
```

These are not alternative decisions: expiry always makes the queue job available for reassignment. The second path applies only if the old worker later sends a result for generation `n`.

### Submission and replay decision

```mermaid
flowchart TB
    A[On-time submission received] --> B[Validate ownership, generation,<br/>range coverage, and result]
    B --> C{Individual validation<br/>passes?}
    C -- No --> D[No vote or credit]
    D --> E{Another attempt allowed<br/>under Q2?}
    E -- Yes --> F[Return same queue job<br/>for a fresh assignment]
    E -- No --> G[Range needs review]
    C -- Yes --> H{Trusted at assignment?}
    H -- Yes --> I[Accept under trusted policy<br/>do not schedule routine replay]
    I --> J[Resolve any existing verifier<br/>under Q8]
    H -- No --> K{Independent verifier<br/>already active?}
    K -- Yes --> L[Use its result when available]
    K -- No --> M[Assign replay job<br/>to a distinct account]
    M --> N{Replay lease expires<br/>before submission?}
    N -- Yes --> O[Clear lease; keep replay job queued]
    O --> P[Reassign to eligible distinct account<br/>with fresh expiry and generation]
    P --> Q[Validate replay submission]
    N -- No --> Q
    L --> R{Two passing results<br/>match canonically?}
    Q --> R
    R -- Yes --> S[Accept range<br/>credit accepted results once]
    R -- No --> T[Continue to tie-break flow]
```

### Tie-break and cleanup

```mermaid
flowchart TB
    A[Pair disagrees or one result fails] --> B[Assign tie-break job<br/>to a third distinct account]
    B --> C{Tie-break lease expires<br/>before submission?}
    C -- Yes --> D[Clear lease; keep job queued]
    D --> E[Reassign same job<br/>with fresh expiry and generation]
    E --> F[Validate tie-break submission]
    C -- No --> F
    F --> G{Two of three completed<br/>valid results agree?}
    G -- Yes --> H[Accept range<br/>credit accepted results once]
    G -- No --> I[Range needs review<br/>no credit until resolved]
    H --> J[Cleanup after Q5 retention<br/>and dependent work finish]
    I --> K{Review outcome}
    K -- Accept supported result --> J
    K -- Reject or close --> L[Range rejected or closed<br/>no credit]
    L --> J
    J --> M([Compact range history remains])
```

## Web sequence diagram: one concurrent reattempt after expiry

The two browser tabs below belong to the same account. The old tab keeps computing after its lease expires while the same queued job is reassigned with a fresh lease, so client work overlaps. Only the new lease generation is live; a late old result is rejected as no submission. The accepted new submission then decides whether independent verification is needed.

```mermaid
sequenceDiagram
    autonumber
    actor Worker as Worker account W
    participant OldTab as Old browser tab
    participant NewTab as Retry browser tab
    participant API as Submission API
    participant Alloc as Range allocator
    participant DB as State store
    actor Verifier as Verifier account V

    Worker->>Alloc: Request candidate range R
    Alloc->>DB: Create queued job J1, role=primary
    Alloc->>DB: Assign J1 generation 1 to W, trusted_at_assignment=false, expiry T1
    Alloc-->>OldTab: Assign J1 with lease expiry T1
    Note over OldTab: J1 work continues locally past T1

    Note over Alloc,DB: At T1 the lease expires with no valid submission
    Alloc->>DB: Clear J1 lease and return same job to queued, generation advances

    Worker->>Alloc: Request work again
    Alloc->>DB: Assign J1 generation 2 to W with fresh expiry T2
    Alloc-->>NewTab: Assign J1 generation 2 (same account may be selected again)

    par Old attempt finishes late
        OldTab->>API: Submit J1 generation 1 after T1
        API->>DB: Check J1 lease generation and expiry
        DB-->>API: Generation 1 expired, generation 2 is current
        API-->>OldTab: Reject as no submission, no validation or credit
    and New attempt completes
        NewTab->>API: Submit J1 generation 2 before T2
        API->>DB: Atomically validate lease and record immutable submission
        DB-->>API: Generation 2 is live, trusted_at_assignment=false
    end

    API->>DB: Decide next step using range state and active jobs
    DB-->>API: No independent verifier is active
    API->>Alloc: Create replay job J3 for R
    Alloc->>DB: Assign J3 to distinct account V
    Alloc-->>Verifier: Assign J3 with its own expiry
    Verifier->>API: Submit J3 before expiry
    API->>DB: Validate J3 and compare canonical results
    DB-->>API: J1 generation 2 and J3 pass and agree
    API->>DB: Atomically accept both results and apply each credit once
    API-->>NewTab: Range accepted
    API-->>Verifier: Range accepted
```

If `trusted_at_assignment=true`, the submission decision can accept the trusted result under the trusted policy without creating J3. If another live job already exists, Q8 addresses whether it is allowed to finish; the server must not create an additional verifier. Q6 and Q7 propose the transaction and concurrency rules for this decision.

## Phase-by-phase behavior and edge cases

### 1. Create and assign the primary job

- Create the job and lease atomically so the range cannot receive duplicate active primary assignments.
- Record the account, candidate range, campaign, lease generation, expiry, evaluator version, and assignment role (`primary`, `replay`, or `tie_break`).
- If the lease expires without a submission, clear the lease and return the same durable primary queue job to `queued`. The next assignment gets a fresh expiry and higher generation. Any account, including the same account, may receive it. The expired lease is not a failed vote.
- If the service crashes after creating the job but before returning the response, an idempotent retry returns the same assignment while the lease remains valid. It must not create a second primary job.
- If the campaign stops or the range is withdrawn, cancel unsubmitted work and reject late results for the cancelled generation.

### 2. Receive and validate a submission

- Freeze the accepted payload for that job ID and lease generation. A retry with the same submission identity returns the previous outcome.
- Validate the schema, account/job ownership, lease generation, candidate-range bounds, evaluator version, complete processing evidence, and exact accounting invariants.
- On a transient server/evaluator failure, keep the job in `validating` or a retryable processing state; do not classify the worker as failed and do not issue credit.
- On an invalid or incomplete on-time worker result, transition the job to `failed`, give it no credit, and let the submission decision choose recovery or review. Repeated invalid results reach `needs_review` under Q2/Q3 rather than being accepted by default.
- Reject a submission received after expiry as no submission at all. The queue job may already have a newer lease, but a submission carrying the old generation cannot be validated or counted. Reject submissions for cancelled, superseded, or terminal jobs as well; they cannot change a newer lease or range decision.

### 3. Schedule and process the replay

- After the primary job reaches `passed`, set the range to `awaiting_replay` and assign a replay job to a different account.
- On replay lease expiry before a valid submission, clear the lease and keep the replay queue job in `queued`; assign it with a fresh expiry to a third distinct account. This replacement behavior is the user's agreed direction.
- Expiry creates no validation vote. Keep only compact assignment history needed to enforce distinct-account validation; apply Q2's cap/escalation once chosen.
- If the replay submits, validate it under the same evaluator version and range definition as the primary. A version mismatch is not an agreement; route to review or issue comparable work under one supported version according to Q1.

### 4. Decide the pair

- If both jobs individually pass and their canonical results match, set the range to `accepted`, mark both jobs `accepted`, and apply credit in one idempotent transaction.
- If one job fails or both passing results disagree, do not credit either yet. The jobs have completed their individual execution; the range moves to `tie_break_assigned`.
- A replay that expires before submission is replaced before pair comparison; it is not treated as the disagreeing or failed validation result. A trusted snapshot can waive routine replay after an accepted result, but it does not change expiry recovery for a job with no submission.

### 5. Resolve a failed pair

- Assign a tie-break to an account distinct from the first two accounts. If its lease expires without a submission, return the same tie-break queue job to `queued` and assign it with a fresh expiry; expiry never counts as a vote.
- Compare up to three completed validation results. A result only counts if it passed individual validation under the same evaluator version.
- With two matching passing results, accept those matching jobs, reject the outlier if one exists, and credit each accepted job once. If no two agree, set the range to `needs_review` and apply no credit.
- Do not automatically run an unbounded number of validations. Q3 recommends human review after three completed results without two-result agreement.
- Majority agreement tolerates one incorrect result. It does not protect against collusion between two accounts; this remains a trust limitation of this policy.

### 6. Apply credit and publish results

- Update each accepted job's credited amount/category/state and the associated account aggregate in one transaction.
- A retry after a crash must observe the persisted decision and not increment the aggregate again.
- Publish winning results only after the range decision reaches `accepted`; retain the validation group and evaluator version as provenance.
- Failed, expired, outlier, cancelled, or unresolved attempts receive no contribution credit. See Q4 for whether accepted replay jobs receive full, split, or no credit.

### 7. Mark cleanup eligibility and remove raw payloads

- A job's individual result may be `passed` or `failed` before its range is settled. Do not remove the evidence needed for pair comparison, a replacement replay, tie-break, or review.
- Once the range decision and credit transaction are terminal, mark eligible submitted jobs `cleanup_eligible` only after the raw-evidence review window and all dependent ingestion/outbox work has ended. Expired lease data is cleared immediately; the durable queue job remains available for reassignment and does not wait for the raw-evidence retention window.
- Delete bulky receipts and transient lease data in bounded, retry-safe batches. Keep compact job outcomes, accepted/rejected attribution, range-level adjudication, account credit state, evaluator version, and winner provenance.
- If cleanup fails partway through, resume without reopening the job, dropping the compact decision, or applying credit a second time.
- Keep raw evidence for the selected review window (Q5), then remove it unless a documented review/dispute hold applies.

## Invariants

- A candidate range receives contribution credit only after two distinct accounts produce passing results that agree under the chosen canonicalization policy, or an explicitly authorized review resolves `needs_review`.
- An expired assignment lease is never counted as a failed validation result and never earns credit.
- At most one active lease exists for a given queue job role at a time; reassignment keeps the queue-job ID and advances its lease generation.
- One account cannot satisfy two independent validation roles for the same range.
- At most one terminal range decision is applied. Repeated requests, late results, process crashes, and cleanup retries cannot overwrite it or duplicate credit.
- Cleanup removes bulky operational evidence only after no validation, adjudication, review, credit, or ingestion operation depends on it.

## Relationship to existing proposals

- [027 database structure improvements](027-database-structure-improvements.md#q5-how-should-job-validation-and-contribution-credit-work-without-an-award-ledger) records the current Q5/Q7 direction. This proposal expands it into separate job and range state machines and exposes decisions that still need review.
- [018 browser volunteer search website](018-browser-volunteer-search-website.md) defines the broader assignment and assurance context; this proposal does not replace its campaign completeness or assurance policy decisions.

## Implementation sequencing

1. Resolve Q1–Q8 and record the accepted policy.
2. Implement explicit job-state and candidate-range-state transitions with guarded, idempotent database updates.
3. Implement lease expiry by returning the persistent queue job to `queued`, issuing a fresh expiry on reassignment, rejecting stale generations, and enforcing replay account distinctness and the chosen expiry cap.
4. Make submission acceptance transactionally choose the next action from the trust snapshot, passing results, and active jobs. Enforce the chosen per-role parallelism limit.
5. Implement pair comparison, tie-break, `needs_review`, credit application, and public assurance provenance.
6. Implement cleanup eligibility and payload retention only after all state readers use compact summaries.
7. Add tests and stories for every state and transition, including expiry, stale submissions, concurrent submissions, pair mismatch, tie-break, no majority, credit retries, and interrupted cleanup.

## Status

**Status:** Proposed<br>
**Created:** 2026-12-09<br>
**Decision carried forward:** Reassign the same queued replay job after lease expiry to a third distinct account with a fresh expiry; an expired lease is not a validation vote.<br>
**Implementation:** Not started
