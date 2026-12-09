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

### Q2. How many times may an unsubmitted assignment expire before the range is escalated?

**Why it matters:** A replay that disappears must not strand the range, but unlimited reassignment can consume work and allow an unreliable range to cycle forever.

**Worked example:** The first replay lease expires without a submission. A third account receives the replacement as agreed. That account also disappears, and subsequent accounts do the same. Without a cap or escalation rule, the range has no bounded path to a terminal outcome.

**Options:**

- **A — Reassign to a new account until a valid result arrives:** Maximizes the chance of completing the range, but has no bound on assignment churn.
- **B — Allow a fixed number of expired assignments, then move the range to review:** Bounds churn and gives an operator a clear escalation point, but can require review when contributors are merely offline.
- **C — Return the range to the ordinary unassigned pool after each expiry:** Reuses the general allocator, but may assign the range repeatedly to accounts that already handled a related job unless exclusion rules are added.

**Recommendation: B — Allow a fixed number of expired assignments, then move the range to review.** Keep the user's agreed rule that the first expired replay is replaced by a third distinct account. Choose the maximum during implementation based on lease duration and observed completion rates; expired jobs do not count as validation results.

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

## Decision inputs and scope

- The user wants a standalone proposal that maps the job states and examines what can happen at each phase.
- The user agrees that when a replay assignment expires before submission, the server should assign a replacement replay to a third distinct account. An expired job is not a failed validation result and does not count toward agreement.
- The current Q5/Q7 text in [027 database structure improvements](027-database-structure-improvements.md) records the starting policy: two matching independent results can be accepted; after disagreement, one more completed validation result is used for two-of-three agreement; unresolved disagreement receives no credit and goes to review. This proposal expands that policy and makes related choices reviewable; its recommendations are not implementation or additional user-approved decisions.
- This proposal covers candidate-range work assignment, validation, adjudication, contribution credit, and cleanup. It does not define account sign-in, candidate-range generation, campaign eligibility, the database migration, or the details of an operator review tool.

## Summary

Define job-level and candidate-range-level state separately. A job records what happened to one worker assignment. The candidate range records whether enough independent jobs agree to accept the result. A replay lease expiry ends that assignment but leaves the range awaiting replay; the allocator gives the replacement to a new account. Only submitted results that finish validation count toward agreement.

## State model

### Individual job states

| State | Meaning | Allowed next states |
| --- | --- | --- |
| `assigned` | A worker account has an active lease for the range. | `submitted`, `expired`, `cancelled` |
| `submitted` | A result was received and made immutable for validation. | `validating` |
| `validating` | The server checks format, ownership, lease generation, evaluator version, range accounting, and result constraints. | `passed`, `failed` |
| `passed` | This job's result passed its own validation. It is a valid vote, but not yet accepted or credited. | `accepted`, `rejected`, `cleanup_eligible` after adjudication |
| `failed` | The submitted result failed an individual validation check. It cannot receive credit. | `rejected`, `cleanup_eligible` after range adjudication |
| `expired` | The lease expired without a valid submission. This is an assignment outcome, not a validation vote. | Terminal for this job; range may receive a replacement assignment |
| `accepted` | The range decision selected this passing job as part of the agreed result. Its contribution is applied once. | `cleanup_eligible` |
| `rejected` | The job failed validation, was an outlier, or was not selected by the terminal range decision. It receives no credit. | `cleanup_eligible` |
| `cancelled` | The assignment was withdrawn before a valid result could be submitted, for example because the campaign was stopped. | `cleanup_eligible` when no late submission can be accepted |
| `cleanup_eligible` | No pending validation, range decision, credit write, review, or other dependent operation needs its raw operational data. | `cleaned` |
| `cleaned` | Bulky operational payloads are removed; compact state and required provenance remain. | Terminal |

An expired job must be fenced by its lease generation. A late submission from an expired generation cannot replace a newer assignment, affect the vote count, or earn credit. A duplicate submission for the same job is idempotent and cannot change its terminal outcome.

### Candidate-range states

| State | Meaning | Typical next state |
| --- | --- | --- |
| `primary_assigned` | The first worker assignment is active. | `awaiting_primary_result` |
| `awaiting_primary_result` | The first job is assigned but has not passed validation. | `awaiting_replay`, replacement assignment, or review |
| `awaiting_replay` | A first job passed; an independent replay is required. | `replay_assigned` |
| `replay_assigned` | The replay lease is active on a distinct account. | `pair_validation`, or remain awaiting replay after expiry/reassignment |
| `pair_validation` | Two submitted results are being compared under the same evaluator version. | `accepted` or `tie_break_assigned` |
| `tie_break_assigned` | A third distinct account is validating the range after pair disagreement/failure. | `adjudicating_three_results`, or remain pending after expiry/reassignment |
| `adjudicating_three_results` | The completed validation results are compared. | `accepted` or `needs_review` |
| `accepted` | Two independent passing results agree and have been credited. | `cleanup_pending` |
| `needs_review` | No two-of-three agreement was reached. No credit is applied pending review. | `accepted`, `rejected`, or `cleanup_pending` after review |
| `rejected` | Review resolved the range as invalid or not creditable. | `cleanup_pending` |
| `cleanup_pending` | Range outcome is settled and raw payload retention/dependency conditions are being checked. | `cleaned` |
| `cleaned` | Raw job payloads are removed and compact range history remains. | Terminal |

The exact persisted status names are a schema choice (Q1); these names describe the intended distinctions, not a required column layout.

## End-to-end flowchart

```mermaid
flowchart TD
    S([Candidate range selected]) --> P[Create primary job: assigned]
    P --> PE{Primary lease expires before submission?}
    PE -- Yes --> PX[Primary job: expired<br/>No vote and no credit]
    PX --> PR[Assign replacement to a new account]
    PR --> P
    PE -- No --> PS[Job: submitted]
    PS --> PV[Job: validating]
    PV --> PP{Individual validation passes?}
    PP -- No --> PF[Job: failed / rejected<br/>No credit]
    PF --> RF{Can primary be replaced<br/>under Q2 policy?}
    RF -- Yes --> PR
    RF -- No --> NR[Range: needs_review<br/>No credit]
    PP -- Yes --> AR[Range: awaiting_replay]
    AR --> R[Assign replay to a distinct account]
    R --> RE{Replay lease expires<br/>before submission?}
    RE -- Yes --> RX[Replay job: expired<br/>Not a failed vote]
    RX --> R3[Assign replacement replay<br/>to third distinct account]
    R3 --> RS[Replay job: submitted]
    RE -- No --> RS
    RS --> RV[Replay job: validating]
    RV --> RP{Replay passes individual validation?}
    RP -- No --> TB[Assign tie-break to another account]
    RP -- Yes --> AG{Same canonical result<br/>as primary?}
    AG -- Yes --> AC[Range: accepted<br/>Accept both jobs and credit once each]
    AG -- No --> TB
    TB --> TEXP{Tie-break lease expires?}
    TEXP -- Yes --> TX[Mark assignment expired<br/>No vote; reassign per Q2]
    TX --> TB
    TEXP -- No --> TS[Tie-break submitted and validated]
    TS --> MAJ{Two completed passing results<br/>agree under Q1?}
    MAJ -- Yes --> AC3[Range: accepted<br/>Accept matching jobs and credit once each]
    MAJ -- No --> NR
    NR --> RVW{Review decision}
    RVW -- Accept supported result --> AC3
    RVW -- Reject / unresolved --> RJ[Range: rejected or closed<br/>No credit]
    AC --> CR[Range: cleanup_pending]
    AC3 --> CR
    RJ --> CR
    CR --> CE{No pending work and<br/>retention conditions met?}
    CE -- No --> CR
    CE -- Yes --> CL[Remove bulky payloads;<br/>retain compact provenance]
    CL --> END([Range: cleaned])
```

## Phase-by-phase behavior and edge cases

### 1. Create and assign the primary job

- Create the job and lease atomically so the range cannot receive duplicate active primary assignments.
- Record the account, candidate range, campaign, lease generation, expiry, evaluator version, and assignment role (`primary`, `replay`, or `tie_break`).
- If the lease expires without a submission, transition the job to `expired`. Reassign the primary role to another account, subject to Q2's proposed cap. The expired job is not a failed vote.
- If the service crashes after creating the job but before returning the response, an idempotent retry returns the same assignment while the lease remains valid. It must not create a second primary job.
- If the campaign stops or the range is withdrawn, cancel unsubmitted work and reject late results for the cancelled generation.

### 2. Receive and validate a submission

- Freeze the accepted payload for that job ID and lease generation. A retry with the same submission identity returns the previous outcome.
- Validate the schema, account/job ownership, lease generation, candidate-range bounds, evaluator version, complete processing evidence, and exact accounting invariants.
- On a transient server/evaluator failure, keep the job in `validating` or a retryable processing state; do not classify the worker as failed and do not issue credit.
- On an invalid or incomplete worker result, transition the job to `failed`, give it no credit, and follow the primary/replay recovery path. Repeated invalid results reach `needs_review` under Q2/Q3 rather than being accepted by default.
- Ignore or quarantine submissions for expired, cancelled, superseded, or already terminal jobs. They cannot change a newer lease or range decision.

### 3. Schedule and process the replay

- After the primary job reaches `passed`, set the range to `awaiting_replay` and assign a replay job to a different account.
- On replay lease expiry before a valid submission, transition that replay job to `expired`; keep the range in `awaiting_replay` and assign a replacement replay to the third distinct account. This replacement behavior is the user's agreed direction.
- Each expiry creates a terminal job record but not a validation vote. Apply Q2's cap/escalation once chosen.
- If the replay submits, validate it under the same evaluator version and range definition as the primary. A version mismatch is not an agreement; route to review or issue comparable work under one supported version according to Q1.

### 4. Decide the pair

- If both jobs individually pass and their canonical results match, set the range to `accepted`, mark both jobs `accepted`, and apply credit in one idempotent transaction.
- If one job fails or both passing results disagree, do not credit either yet. The jobs have completed their individual execution; the range moves to `tie_break_assigned`.
- A replay that expires before submission is replaced before pair comparison; it is not treated as the disagreeing or failed validation result.

### 5. Resolve a failed pair

- Assign a tie-break to an account distinct from the first two accounts. Replace an expired tie-break assignment under Q2 without counting it as a vote.
- Compare up to three completed validation results. A result only counts if it passed individual validation under the same evaluator version.
- With two matching passing results, accept those matching jobs, reject the outlier if one exists, and credit each accepted job once. If no two agree, set the range to `needs_review` and apply no credit.
- Do not automatically run an unbounded number of validations. Q3 recommends human review after three completed results without two-result agreement.
- Majority agreement tolerates one incorrect result. It does not protect against collusion between two accounts; this remains a trust limitation of this policy.

### 6. Apply credit and publish results

- Update each accepted job's credited amount/category/state and the associated account aggregate in one transaction.
- A retry after a crash must observe the persisted decision and not increment the aggregate again.
- Publish winning results only after the range decision reaches `accepted`; retain the validation group and evaluator version as provenance.
- Failed, expired, outlier, cancelled, or unresolved jobs receive no contribution credit. See Q4 for whether accepted replay jobs receive full, split, or no credit.

### 7. Mark cleanup eligibility and remove raw payloads

- A job's individual result may be `passed` or `failed` before its range is settled. Do not remove the evidence needed for pair comparison, a replacement replay, tie-break, or review.
- Once the range decision and credit transaction are terminal, mark eligible jobs `cleanup_eligible` only after their retry window and all dependent ingestion/outbox work has ended.
- Delete bulky receipts and transient lease data in bounded, retry-safe batches. Keep compact job outcomes, accepted/rejected attribution, range-level adjudication, account credit state, evaluator version, and winner provenance.
- If cleanup fails partway through, resume without reopening the job, dropping the compact decision, or applying credit a second time.
- Keep raw evidence for the selected review window (Q5), then remove it unless a documented review/dispute hold applies.

## Invariants

- A candidate range receives contribution credit only after two distinct accounts produce passing results that agree under the chosen canonicalization policy, or an explicitly authorized review resolves `needs_review`.
- An expired assignment is never counted as a failed validation result and never earns credit.
- At most one active lease exists for a given job role at a time; a replacement uses a new job ID and lease generation.
- One account cannot satisfy two independent validation roles for the same range.
- At most one terminal range decision is applied. Repeated requests, late results, process crashes, and cleanup retries cannot overwrite it or duplicate credit.
- Cleanup removes bulky operational evidence only after no validation, adjudication, review, credit, or ingestion operation depends on it.

## Relationship to existing proposals

- [027 database structure improvements](027-database-structure-improvements.md#q5-how-should-job-validation-and-contribution-credit-work-without-an-award-ledger) records the current Q5/Q7 direction. This proposal expands it into separate job and range state machines and exposes decisions that still need review.
- [018 browser volunteer search website](018-browser-volunteer-search-website.md) defines the broader assignment and assurance context; this proposal does not replace its campaign completeness or assurance policy decisions.

## Implementation sequencing

1. Resolve Q1–Q5 and record the accepted policy.
2. Implement explicit job-state and candidate-range-state transitions with guarded, idempotent database updates.
3. Add replay expiry replacement, distinct-account enforcement, and the chosen retry cap.
4. Implement pair comparison, tie-break, `needs_review`, credit application, and public assurance provenance.
5. Implement cleanup eligibility and payload retention only after all state readers use compact summaries.
6. Add tests and stories for every state and transition, including expiry, stale submissions, pair mismatch, tie-break, no majority, credit retries, and interrupted cleanup.

## Status

**Status:** Proposed<br>
**Created:** 2026-12-09<br>
**Decision carried forward:** Replace a replay that expires before submission with a replay assigned to a third distinct account; an expired job is not a validation vote.<br>
**Implementation:** Not started
