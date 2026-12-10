# 029: Candidate-range validation state machine

## Accepted decisions

- **Q1 — A:** Compare canonical range findings under the same evaluator version.
- **Q2 — B:** Requeue the same job after expiry and escalate a candidate range
  after **50 expired assignment leases in one validation cycle**. Count
  expiries across primary, replay, and tie-break jobs. On the 50th expiry,
  pause automatic assignments and move the range to `needs_review`. An
  administrator may close the range without credit or explicitly start a new
  validation cycle; preserve the previous cycle's expiry count in its history.
- **Q3 — A:** Send indecisive three-way results to admin review with no credit
  until an administrator selects a passing result or rejects all attempts.
- **Q4 — A:** Credit each accepted job once.
- **Q5 — B:** Delete raw receipts after adjudication and ingestion finish; keep
  compact decision evidence. Do not clean up evidence while admin review or
  another dependent operation remains open.
- **Q6 — A:** Permit at most one active job per range role.
- **Q7 — B:** Let already-active verification finish, but create no additional
  jobs after the trusted result is accepted.
- **Q8 — A:** Record one idempotent negative outcome and define trust changes
  separately.
- **Q9 — A:** Apply a fixed, versioned Reliability decrease once per
  individually invalid job.
- **Reliability reward timing:** Individual validation is provisional. Grant
  the +1 Reliability point only after the terminal range decision accepts the
  result. In a two-of-three decision, also grant the previously accepted +1
  agreement bonus to both matching accounts. A three-way outlier gets no
  positive point and loses 10 Reliability points.

## Decision rationale

The alternatives below explain the accepted decisions. The accepted-decision
paragraphs and the summary above control where an older recommendation differs.

### Q1. What counts as two results agreeing?

**Why it matters:** The system must compare replay results consistently across workers and evaluator versions. A loose comparison could accept different outputs; an exact byte comparison could reject equivalent results whose serialization order differs.

**Worked example:** The results endpoint accepts an envelope with `submissionId`, `assignment`, and `result`. For a length-16 assignment, the assignment's seven-nibble `prefix` identifies the complete nine-nibble suffix range; the submitted result does not repeat its interval or the fixed campaign length. The nine varying suffix nibbles mean candidates in the same assignment can have different effective program lengths: remove trailing zero nibbles from each 16-cell memory image to get that candidate's effective length. The result therefore reports the best score and the complete tied winner set separately for each effective program length. Here are two submissions for prefix `0000000` (which identifies interval `[0, 68719476736)`). They came from different jobs and leases, but report the same range findings. The second worker also reports winner IDs in a different order:

```json
{
  "submissionId": "sub-primary-01",
  "assignment": {
    "protocolVersion": 3,
    "kind": "assigned-interval",
    "jobId": "job-primary-01",
    "campaignId": "campaign-42",
    "runId": "run-primary-01",
    "lease": { "generation": "1", "token": "<primary-token>", "expiresAt": "<primary-expiry>" },
    "evaluator": { "semanticsRevision": "sem-3", "buildId": "build-8" },
    "prefix": "0000000"
  },
  "result": {
    "protocolVersion": 3,
    "kind": "unit-result",
    "jobId": "job-primary-01",
    "campaignId": "campaign-42",
    "runId": "run-primary-01",
    "leaseGeneration": "1",
    "evaluator": { "semanticsRevision": "sem-3", "buildId": "build-8" },
    "outcomes": { "halted": "4", "cycled": "28", "pruned": "68719476704", "errors": "0" },
    "winnersByLength": {
      "15": { "bestScore": "37", "winners": [{ "id": "16" }, { "id": "32" }] },
      "16": { "bestScore": "42", "winners": [{ "id": "17" }, { "id": "255" }] }
    }
  }
}
```

The replay has its own submission, job, run, and lease identifiers. Its `result` otherwise has the same values, with the IDs in the length-15 tie listed as `32` then `16` and the length-16 tie listed as `255` then `17`. The server first validates each envelope and result against that worker's assignment. It then compares the canonical range findings as follows:

The fixed campaign length is taken from the assignment, so the result does not repeat it. Each `winnersByLength` entry owns the best score for that effective length and its complete tied winner IDs. Where a tie set is too large to enumerate, the protocol will need an exact compact representation rather than silently omitting tied candidates.

| Field(s) | Equality rule for the two results |
| --- | --- |
| `assignment.protocolVersion`, `assignment.kind` | Each assignment must use the supported protocol and `assigned-interval` kind. They must be the same protocol/kind for the reports to be comparable. |
| `assignment.campaignId`, `assignment.evaluator.*` | Must agree across the two assignments; each result must repeat those values exactly. |
| `assignment.prefix` (or `assignment.interval` and `assignment.length` for a non-compact assignment) | Must identify the same candidate range. For this length-16 example, both prefixes are `0000000`; the parser expands each to `[0, 68719476736)` and validates winner IDs and outcome totals against that range. |
| `assignment.jobId`, `assignment.runId`, `assignment.lease.generation` | Bind one assignment to its own result. The corresponding values in the other worker's assignment may differ; they are checked against that worker's result rather than compared for equality. |
| `assignment.lease.token`, `assignment.lease.expiresAt` | Validate that worker's lease authorization and submission timing. These are expected to differ and are not result-equality fields. |
| `protocolVersion`, `kind` | Must be exactly equal and supported (`3`, `unit-result`). |
| `campaignId` | Must be equal; both jobs must belong to the same campaign. |
| `winnersByLength` key | Must be the candidate's effective program length, derived by removing trailing zero padding from its fixed-width candidate. The server checks each winner ID against the assigned prefix and the effective-length key. |
| `evaluator.semanticsRevision`, `evaluator.buildId` | Must be equal; results produced under different evaluator semantics/builds are not comparable as agreement. Each must also match its own assignment. |
| `outcomes.halted`, `outcomes.cycled`, `outcomes.pruned`, `outcomes.errors` | Each count must be numerically equal. Counts must sum to the range size implied by the assigned prefix (exactly `16^9` here), and `errors` must be zero for an individually valid result. |
| `winnersByLength` | The effective-length keys must match. For each key, `bestScore` and the complete set of tied winner IDs must match. Compare IDs as sets sorted numerically, so array order is ignored. A candidate ID may appear under only the key matching its effective program length. Duplicate IDs within or across length buckets are invalid. Omit a length key when the range contains no halting candidate of that effective length. |
| `jobId`, `runId`, `leaseGeneration` | Validate each against that result's own assignment, but do not require equality between workers: these identify separate jobs/leases, not the range findings. |
| `submissionId` | Identifies an individual submission for idempotency. It is not expected to match another worker's ID. The server canonicalizes and hashes the result internally; clients do not transmit a content hash. |
| `validation` | Not sent by the worker; the coordinator adds this state after parsing, so it is excluded from comparison. |

The server's internal canonical digest binds a submission to the range derived from its assignment, even though the result does not repeat `interval` or the fixed campaign length. Digests from independent jobs may differ because they include job/run/lease identity. Q1's cross-job comparison therefore uses a separate versioned canonical agreement form: validate job-bound identity first, then compare the shared range findings above. This makes object-key order irrelevant, orders effective-length keys numerically, and sorts winner IDs within each length bucket before comparison. Every tied maximum for each effective length must be returned; returning only one representative or only a tie count is insufficient to detect disagreement in the winner set.

**Options:**

- **A — Compare a canonical result under the same evaluator version:** Normalize the complete accepted result, including the winning candidate, score, and range accounting fields, then compare canonical forms. This is deterministic and supports retry-safe decisions, but requires a versioned canonicalization contract.
- **B — Compare only the winning candidate and score:** Easier to implement, but can miss discrepancies in coverage or accounting evidence.
- **C — Let an operator decide whether two results are equivalent:** Flexible for edge cases, but slows routine acceptance and makes automatic credit harder to explain.

**Accepted decision: A — Compare canonical range findings under the same evaluator version.** Validate each result's job and lease identity against its own assignment, then compare the shared range scope, evaluator, complete outcome counts, and per-effective-length best scores and full tied winner sets. Canonicalize decimal values, order effective-length keys numerically, and sort winner IDs numerically so JSON property order and array order do not affect agreement. Compute any per-submission digest internally for storage integrity; define a separate, versioned canonical agreement form that omits job/run/lease-specific identifiers.

### Q2. How should repeated expired assignments be bounded?

**Why it matters:** An expired assignment should be cleared and its durable queue job made available immediately. A new assignment may go to a different person or to the same person if they request it next. A replay that disappears must not strand the range, but unlimited expiries can consume work and leave a range cycling forever.

**Worked example:** The first replay lease expires without a submission. A third account receives the replacement as agreed. That account also disappears, and subsequent accounts do the same. Without a cap or escalation rule, the range has no bounded path to a terminal outcome.

**Options:**

- **A — Return the range to the available pool after each expiry, without a retry counter:** Keeps expiry recovery simple and allows any account to take the work, but has no bound on assignment churn.
- **B — Return it to the pool and escalate after a fixed number of expiries:** Allows the same account to take it again while bounding repeated non-submissions, but requires a threshold and a review path.
- **C — Retain an expiry counter and assign only to a different account each time:** Avoids repeated assignment to the same account, but can unnecessarily exclude a willing contributor who is available again.

**Accepted decision: B — Return it to the pool and escalate after 50 expiries in one validation cycle.** Count each expired assignment lease for the candidate range across its primary, replay, and tie-break jobs. For expiries 1–49, clear the expired lease, keep the same queue job, and make it available for reassignment with a fresh expiry; do not exclude the previous account from a later primary assignment. On expiry 50, clear the lease, pause automatic assignments, and move the range to `needs_review` before another assignment is issued. An administrator may close the range without credit or explicitly start a new validation cycle that requeues the pending job; keep the prior cycle's count and decision in compact history. An expired assignment is never a validation result. Replay replacements continue to use a distinct account.

### Q3. What happens if three completed validation results produce no two-result agreement after applying the trusted-result rule?

**Why it matters:** A valid result from exactly one trusted worker takes precedence over a discrepant untrusted result, so that pair does not need a tie-break. A tie-break is only assigned after two individually valid results disagree; an invalid result never counts as a vote or a reason to assign a tie-break. After that valid pair disagreement, the third result must also pass individual validation before it can count toward agreement. If the three passing results remain indecisive, credit and campaign progress need a defined terminal outcome.

**Worked example:** Two untrusted workers disagree and a third returns a result that matches neither. Automatically choosing one would reward a result without independent agreement. If exactly one of the first two workers had been trusted and both results passed individual validation, the trusted-result rule would already resolve that pair without a third job.

**Options:**

- **A — Mark the range `needs_review`, withhold credit, and resolve it in an admin screen:** Preserves the trust threshold and bounds automatic work. An administrator sees all three job results and their individual validation outcomes, then selects a passing result or rejects all three and restarts the range.
- **B — Automatically assign more validators until a majority appears:** Can resolve more cases without operators, but creates unbounded work and allows a coordinated majority to dominate.
- **C — Accept the earliest passing result:** Keeps progress moving, but discards the purpose of independent validation when results disagree.

**Accepted decision: A — Mark the range `needs_review` and withhold credit pending an administrator decision.** Provide an admin review screen for indecisive three-way checks. It shows the results and individual validation outcomes for all three jobs. An administrator can select one individually valid result as the winner, or reject all three results and restart the same candidate range from a fresh primary assignment. No credit is applied unless a result is selected and accepted. Preserve raw results while review is open; after the review decision and dependent ingestion finish, Q5 cleanup applies.

### Q4. How should contribution credit be allocated when two jobs are accepted?

**Why it matters:** The validation policy may accept two workers' jobs for one candidate range. The account aggregate needs a stable rule that cannot double-credit retries or silently favor one worker.

**Worked example:** Two distinct accounts independently process the same range and their results agree. The acceptance transaction must decide whether to credit both accounts for their completed work or treat the range as one contribution unit.

**Options:**

- **A — Credit each accepted job once:** Recognizes both workers' completed processing and fits per-job contribution records, but awards more total credit for verified ranges than for single-worker work.
- **B — Credit only the first job; treat the replay as verification overhead:** Keeps total range credit constant, but gives no contribution credit to the second worker even though they processed the range.
- **C — Split one range credit between accepted jobs:** Keeps total credit constant while recognizing both, but needs a weighting and rounding rule.

**Accepted decision: A — Credit each accepted job once.** Store each applied amount and current credited state on that job, and update the account aggregate atomically with the acceptance decision. The increased aggregate credit for redundantly processed work is the cost of recognizing both accepted jobs.

### Q5. How long should raw evidence remain after the range reaches an outcome?

**Why it matters:** Cleanup must leave enough evidence to explain credit, winner provenance, review outcomes, and any permitted correction, while avoiding indefinite storage of full receipts.

**Worked example:** A range reaches two-of-three agreement and is credited. A later integrity concern arises after raw receipts have been deleted. A compact summary may prove which jobs were accepted but may not contain enough detail to investigate the concern.

**Options:**

- **A — Keep raw receipts for a fixed review window, then retain compact decision evidence:** Supports time-bounded investigations and predictable storage, but requires selecting and publishing the window.
- **B — Delete raw receipts as soon as adjudication and ingestion finish:** Minimizes storage, but limits later investigation to compact evidence.
- **C — Retain all raw receipts indefinitely:** Maximizes audit detail, but database usage grows with completed work.

**Accepted decision: B — Delete raw receipts as soon as adjudication and ingestion finish.** Retain compact decision evidence and provenance. Keep raw evidence while validation, pair or three-way adjudication, admin review, credit application, or dependent ingestion remains incomplete; remove it in bounded, retry-safe cleanup once those operations finish. No fixed post-decision retention window is required.

### Q6. How many active attempts may run for the same candidate range?

**Why it matters:** Parallel work can reduce waiting after a slow or uncertain result, but too many active attempts waste solver capacity and create more results to adjudicate.

**Worked example:** An untrusted primary assignment immediately queues one replay. If two allocator requests race to claim replay work without checking the active-job set, they could create duplicate replay jobs for the same range.

**Options:**

- **A — Permit at most one active job per range role:** Allows a primary, replay, and tie-break to overlap when their roles differ, while preventing duplicate assignments for one role. Requires a transactional uniqueness rule.
- **B — Permit a configurable number of active jobs per range:** Can accelerate validation but needs a policy for reconciling many results and can spend substantial capacity on one range.
- **C — Never overlap jobs for one range:** Simplifies ownership and result ordering, but increases latency when a worker is slow and discards useful parallelism.

**Accepted decision: A — Permit at most one active job per range role.** It allows parallel processing across primary/replay roles, prevents duplicate replay assignments, and gives submission handling a clear check before it schedules the next step.

### Q7. What should happen to an independent job already active when a trusted result is accepted?

**Why it matters:** A trusted submission may waive routine replay, but a replay might already be running because the range was assigned in parallel or the other submission arrived first. The system needs to decide whether that work remains required, is canceled, or can still contribute evidence.

**Worked example:** A trusted worker submits a valid result while a replay job for the same range is still assigned to another account. If the server accepts the trusted result immediately, the replay may finish after the range is closed. If the server waits for it, trusted status has not avoided the replay delay.

**Options:**

- **A — Cancel any unsubmitted verifier and ignore any later result:** Lets a trusted result finish without routine replay, but may discard work already in progress.
- **B — Let already-active verification finish, but create no additional jobs:** Preserves work already underway and may provide extra evidence, but the trusted path can still wait if the result is required before closing.
- **C — Always wait for all active verifiers before accepting:** Uses all already-assigned work, but makes trusted treatment dependent on the slowest active job.

**Accepted decision: B — Let existing work finish, but do not create additional verification jobs.** A trusted result should not spawn a retry; work already assigned should not be silently deleted. The range may accept the trusted answer immediately, but keep the already-active verifier job eligible to submit until its own lease expires. If the server receives its submission before expiry, validate it without any further deadline. If its passing result disagrees, retain the trusted answer and negatively rate the untrusted result; if it matches, retain it as corroboration. This evidence may update the verifier's outcome and rating but cannot replace the accepted answer or reopen the range. A submission received after verifier-lease expiry remains no submission.

### Q8. How should a negative rating for a discrepant untrusted result in a trusted two-way override affect future trust?

**Why it matters:** When two individually valid results disagree and exactly one worker was trusted at assignment time, the trusted result is authoritative and the untrusted result should receive a negative rating without a tie-break. The separately agreed 10-point penalty applies to an outlier identified by a three-way check; this question is only about the two-way trusted override.

**Worked example:** A trusted worker and an untrusted worker both pass individual validation, but their canonical results differ. The server accepts the trusted worker's submitted result verbatim and records one negative rating for the untrusted worker. There is no third result and therefore no three-way outlier penalty. A retry of the same submission must not apply the rating twice.

**Options:**

- **A — Record an idempotent negative outcome, then change trust only under a separately defined threshold or review:** Preserves evidence and avoids demoting a worker based on one discrepancy, but requires a future trust policy.
- **B — Decrement a numeric reliability score and demote at a configured threshold:** Makes ratings actionable and accumulative, but requires score weights, thresholds, and protections against coordinated manipulation.
- **C — Revoke trusted status after one discrepant result:** Responds quickly to possible misconduct, but risks overreacting to evaluator defects or exceptional errors.

**Accepted decision: A — Record one negative outcome per resolved job and define trust changes separately.** Store the reason and the trusted comparison that established the discrepancy. The numeric weight and any trust-status transition remain open until the trust policy is designed.

### Q9. How large should the Reliability decrease be when an individual result fails validation?

**Why it matters:** Every individually invalid client result lowers the submitting account's Reliability, regardless of whether that account was trusted for the assignment. A consistent, retry-safe penalty is needed; an infrastructure or evaluator failure must not be misattributed to a worker.

**Worked example:** A trusted account submits an on-time result that fails an exact accounting invariant. The server rejects it, applies one Reliability decrease to that account, raises a critical investigation alert, and puts the range into review. Retrying the same submission must not apply another decrease.

**Options:**

- **A — Apply a fixed, versioned decrease once per individually invalid job:** Easy to explain and make idempotent, but does not scale the penalty by severity or history.
- **B — Apply a severity-weighted decrease under a versioned policy:** Distinguishes minor format defects from substantive invalid work, but requires stable severity categories and calibration.
- **C — Accumulate invalid outcomes first, then apply a thresholded decrease:** Reduces the impact of isolated mistakes, but delays the Reliability signal and needs a threshold.

**Accepted decision: A — Apply a fixed, versioned decrease once per individually invalid job.** Decrease the submitting account's Reliability whether or not it was trusted. Keep trust-status changes separate from the score decrease; the exact amount must be selected as part of the Reliability policy. Do not reduce Reliability for transient service or evaluator failures.

## Decision inputs and scope

- The user wants a standalone proposal that maps the job states and examines what can happen at each phase.
- The user wants expired work to remain queued for reassignment with a fresh expiry. Any account, including the same account, may receive the next primary assignment. A result received by the server after the old lease expires is rejected and treated as no submission. Replay replacements still use a distinct third account to preserve independent verification.
- The user agrees that when a replay assignment expires before submission, the assignment should be cleared and the same queued replay offered to a third distinct account. An expired assignment is not a failed validation result and does not count toward agreement.
- **Agreed behavior:** Record each assignment's trust status. A trusted primary assignment does not create routine replay; a validated on-time trusted result can satisfy the trusted assurance path. An untrusted primary assignment creates one replay queue job immediately, before either result is submitted. The replay can be claimed by a distinct account and processed concurrently. If two passing results disagree and exactly one worker was trusted at assignment time, accept that trusted worker's result verbatim, reject and negatively rate the untrusted result, and do not assign a tie-break. A tie-break is available only when both results passed individual validation and disagree, with no trusted override. Invalid results follow failure recovery or review and never count as a vote toward tie-break or majority. If a lease expires, return that same queue job for reassignment with a fresh expiry. Q7 proposes letting an already-active verifier finish and applying the same comparison rule without reopening an accepted range.
- The current Q5/Q7 text in [027 database structure improvements](027-database-structure-improvements.md) records the starting policy: two matching independent results can be accepted; after disagreement, one more completed validation result is used for two-of-three agreement; unresolved disagreement receives no credit and goes to review. This proposal expands that policy. Its accepted decisions are recorded above; implementation remains separate.
- This proposal covers candidate-range work assignment, validation, adjudication, contribution credit, and cleanup. It does not define account sign-in, candidate-range generation, campaign eligibility, the database migration, or the details of an operator review tool.

## Summary

Define durable queue-job, assignment-lease, and candidate-range states separately. The queue job represents work for a range and role; it remains in the queue across expiry. Each assignment lease identifies the worker, trust snapshot, generation, and expiry. Expiry applies only while waiting for that assignment's submission to arrive: receiving a submission before the deadline closes the lease and moves the job to `submitted`. Validation and adjudication then continue without any lease expiry, regardless of how long they take. When the first worker is trusted, queue only that job; when the first worker is untrusted, atomically create and queue one independent replay immediately. The two jobs can run concurrently. If no submission arrives by expiry, clear only that lease and return its same queue job to `queued`; assign it later with a fresh expiry and higher generation. Count expiries for all job roles against the candidate range's current validation cycle. After the 50th expiry, pause new assignments and escalate to `needs_review`; allow already-active leases to resolve. An administrator can close the range without credit or explicitly start a new validation cycle, preserving the prior cycle's expiry count in history. Reject submissions received after expiry against the expired generation as no submission. At submission acceptance, inspect both roles' states and compare valid results when available.

## State model

### Individual job states

| State | Meaning | Allowed next states |
| --- | --- | --- |
| `queued` | Durable work for one candidate range and role is waiting for an assignment. This queue job remains when an assignment expires. | `assigned`, `cancelled` |
| `assigned` | A worker account has the current lease for the range. The expiry deadline applies only until the server receives a submission. Store the lease generation, expiry, and a snapshot of whether the account was trusted when assigned, plus the trust-policy version. | `submitted`, `cancelled`, or `queued` if expiry occurs first |
| `submitted` | A result arrived before expiry and is immutable for validation. The assignment lease is closed; expiry no longer applies. | `validating` |
| `validating` | The server checks format, ownership, lease generation, evaluator version, range accounting, and result constraints. Validation may take any amount of time and is not subject to the assignment expiry. | `passed`, `failed` |
| `passed` | This job's result passed its own individual validation. It is eligible to be compared, but is not yet accepted, credited, or awarded positive Reliability. | `accepted`, `rejected`, `cleanup_eligible` after adjudication |
| `failed` | The submitted result failed an individual validation check. It cannot receive credit and causes one idempotent decrease to the submitting account's Reliability, regardless of trust status. A trusted failure also requires critical investigation. | `rejected`, `cleanup_eligible` after range adjudication |
| `accepted` | The final range decision selected this passing job's result. If it is not identified as the three-way outlier, apply its contribution credit and +1 Reliability once. The two-of-three agreement bonus is applied separately to both matching accounts. | `cleanup_eligible` |
| `rejected` | The job failed validation, was an outlier, or was not selected by the terminal range decision. It receives no credit or positive Reliability. Apply any applicable invalid-result or outlier penalty. | `cleanup_eligible` |
| `cancelled` | The assignment was withdrawn before a valid result could be submitted, for example because the campaign was stopped. | `cleanup_eligible` when no late submission can be accepted |
| `cleanup_eligible` | No pending validation, range decision, credit write, review, or other dependent operation needs its raw operational data. | `cleaned` |
| `cleaned` | Bulky operational payloads are removed; compact state and required provenance remain. | Terminal |

Expiry ends an assignment lease, not the durable queue job. The lease's only deadline is submission receipt: if the server receives the submission before expiry, it closes the lease and records the job as `submitted`; all later validation, comparison, review, and credit work is independent of that deadline. If expiry occurs before any submission arrives, clear the worker/expiry fields and move the same job back to `queued`. The next assignment gets a fresh expiry and a strictly higher lease generation. A submission received after expiry carrying the old generation is rejected as no submission even if the same queue job has already been reassigned. Where distinct-account replay rules require it, retain only the compact account/generation assignment history needed to enforce them; bulky payloads are not retained. A duplicate submission for a live generation is idempotent and cannot change its terminal outcome.

### Candidate-range states

| State | Meaning | Typical next state |
| --- | --- | --- |
| `primary_available` | The durable primary job is queued with no active lease. | `primary_assigned` |
| `primary_assigned` | The primary queue job has an active worker lease. | `awaiting_primary_result`, `awaiting_replay`, or `primary_available` |
| `awaiting_primary_result` | The primary submission has not arrived yet, or an on-time submission is still being validated. Once a submission arrives, its lease is closed and cannot expire during validation. | `awaiting_replay`, `pair_validation`, `primary_available`, `accepted`, or review |
| `awaiting_replay` | An independent replay is required; for an untrusted first assignment its queue job is created immediately, before the primary submission. | `replay_available`, `replay_assigned`, or `pair_validation` |
| `replay_available` | The durable replay job is queued with no active lease, created on an untrusted first assignment or returned after expiry. | `replay_assigned` |
| `replay_assigned` | The replay lease is active on a distinct account. | `pair_validation` or `replay_available` |
| `pair_validation` | Two submitted results are being compared under the same evaluator version. A tie-break is permitted only if both results individually passed and disagree, and no trusted-result override applies. | `accepted`, `tie_break_assigned`, or `needs_review` |
| `tie_break_assigned` | A third distinct account is validating the range after two individually valid results disagree without a trusted-result override. | `adjudicating_three_results` if the tie-break result passes; `needs_review` if it fails; or remain pending after expiry/reassignment |
| `adjudicating_three_results` | The completed validation results are compared. | `accepted` or `needs_review` |
| `accepted` | The assurance policy is satisfied: a trusted result was validated, two independent passing results agree, a trusted result resolved a discrepancy against an untrusted result, or review authorized acceptance. | `cleanup_pending` |
| `needs_review` | No two-of-three agreement was reached, a critical validation condition requires investigation, or 50 assignment leases expired during the current validation cycle. No credit is applied pending review. At the expiry cap, new assignments pause while already-active leases resolve. | `accepted` if an administrator selects a passing result; `primary_available` if an administrator starts a new validation cycle; or `rejected` if review closes it without credit |
| `rejected` | Review resolved the range as invalid or not creditable. | `cleanup_pending` |
| `cleanup_pending` | Range outcome is settled and all validation, review, credit, and ingestion dependencies are being checked. | `cleaned` |
| `cleaned` | Raw job payloads are removed and compact range history remains. | Terminal |

The exact persisted status names are a schema choice; these names describe the intended distinctions, not a required column layout. The queue job and lease are distinct concepts even if a first implementation stores some fields together. A trusted flag is captured per lease, not read retroactively at submission time, so a later trust change cannot silently change the assurance path for an in-flight job. Persist an expiry count for each validation cycle and a compact lifetime history; increment it once for each lease that actually expires, including primary, replay, and tie-break leases. When the count reaches 50, issue no new assignments for that range. Let leases already active resolve under their existing deadlines, then move the range to `needs_review`. An administrator's explicit restart starts a new cycle with its own count; the historical count is retained and is never reset silently.

### Account Reliability score

Reliability is an account-level integer score, separate from contribution credit, administrator role, and trusted-contributor status. Apply score changes idempotently so a retried validation or adjudication cannot award or subtract points twice. Individual validation alone is provisional: no positive Reliability is granted until the final range decision confirms which result is accepted.

- Initialize every account with **5 Reliability points** when this field is introduced; new accounts also start at 5.
- Each job selected by the final accepted range decision adds **1 point** to its submitting account, whether the account was trusted or untrusted, unless the same three-way decision identifies it as the inconsistent outlier. Passing individual result validation alone does not add this point. An outlier receives no positive Reliability even if the trusted-result rule selects its answer; its -10 penalty reflects the inconsistency.
- When exactly two of three individually valid results agree, add **1 additional Reliability point to each of the two agreeing accounts** when the three-way decision is recorded. This agreement bonus is separate from the +1 point for each accepted job and applies regardless of trust status.
- When a three-way check finds two matching, individually valid results and one individually valid outlier, immediately subtract **10 points** from the outlier account, whether or not that account was trusted. The outlier receives no positive +1 Reliability point, even if the trusted-result rule selects its answer. This score penalty is separate from answer selection. Apply it once when the three-way decision is recorded. If no two results agree, there is no identified outlier and this penalty does not apply.
- Any individually invalid result decreases the submitting account's Reliability regardless of trust status; Q9 accepts a fixed, versioned, idempotent decrease, with its numeric value to be set in implementation. Do not change Reliability for a transient server or evaluator failure.
- Do not grant new candidate-range assignments to an account whose Reliability is below zero. An account at exactly zero remains eligible. This gate applies to new assignments; it does not cancel jobs already assigned to that account.
- A Reliability change does not by itself grant or revoke trusted-contributor status or an administrator role. Trusted invalid results still trigger the critical investigation path.

**Example:** A new account starts at 5. A result that passes individual validation remains at 5 while the range is undecided. If it is accepted as one of the two matching results in a three-way check, its job reward raises it to 6 and the agreement bonus raises it to 7. If instead a three-way check identifies it as the outlier, it receives no positive point and loses 10, leaving the account at -5; this also applies if the trusted-result rule selects its answer. The account can keep assignments already in progress but will receive no new candidate-range assignments.

## Flowcharts

The earlier single chart mixed assignment expiry, validation, replay, tie-break, and cleanup in one graph. Mermaid routed its feedback edges across the diagram, making the reading order hard to follow. These smaller top-to-bottom charts separate those phases. The shared assignment-lease loop below applies to primary, replay, and tie-break jobs; the other diagrams refer to it as one block instead of duplicating its transitions. Repeat the loop for every expiry. Q2 moves the range to review at 50 expired assignment leases in one validation cycle.

### Initial assignment and concurrent replay

```mermaid
flowchart TB
    A([Candidate-range work is queued]) --> B[Choose an account with<br/>Reliability at least zero]
    B --> C[Assign the primary job<br/>capture worker trust status]
    C --> D{Is this worker<br/>trusted?}
    D -- Yes --> E[Primary uses the shared<br/>assignment-lease loop below;<br/>no routine replay is queued]
    E --> F[On-time result follows<br/>the trusted validation path]
    D -- No --> G[Immediately create one replay<br/>queue job for this range]
    G --> H[Offer replay to a distinct account<br/>with Reliability at least zero]
    H --> I[Primary and replay jobs<br/>run concurrently]
    I --> J[Primary and replay each use the<br/>shared assignment-lease loop below;<br/>when both results validate, cross-check]
```

The trust snapshot controls whether a replay is created when the primary lease is assigned. If that lease expires, the same primary job is requeued; a later assignment can create the replay if its worker is untrusted and no replay already exists.

### Shared assignment-lease loop: primary, replay, or tie-break

```mermaid
flowchart TB
    A[Durable queue job is available<br/>for one role] --> B[Assign current generation g<br/>with expiry Tg]
    B --> C{What happens while the current<br/>lease generation g is active?}
    C -- On-time submission for g --> D[Close lease at receipt<br/>mark job submitted]
    D --> E[Validate asynchronously<br/>expiry no longer applies]
    E --> F([Lease loop ends])
    C -- Expiry Tg before submission --> G[Record one expiry<br/>for this range and cycle]
    G --> X{Is this the 50th expiry<br/>in the current cycle?}
    X -- No --> H[Clear expired lease<br/>keep the same queue job]
    H --> P[Reassign the same job<br/>with fresh expiry and generation g+1]
    P --> B
    X -- Yes --> J[Clear expired lease<br/>pause new assignments;<br/>let other active leases resolve]
    J --> K[Escalate range to needs_review]
    K --> L{What does the admin decide?}
    L -- Start new validation cycle --> M[Preserve prior cycle history;<br/>queue range for a fresh primary job]
    M --> A
    L -- Close without credit --> N([Range closed; no credit])
    C -- Late submission from an older generation --> O[Reject stale result<br/>as no submission]
    O --> C
```

The same loop applies to a primary, replay, or tie-break queue job. The expiry clock runs only while the current generation is assigned and has no submission. An on-time receipt closes that lease immediately; validation can continue for as long as needed without requeueing the job. Expiry 1–49 in the current range cycle clears the lease and reassigns the same queue job with a fresh expiry and higher generation. Expiry 50 pauses new assignments for the range and escalates it; other leases already active may resolve, but no additional leases are issued until an administrator explicitly starts a new cycle. A late result from any older generation is rejected as no submission and does not interrupt the current generation's loop. Role-specific account-distinctness rules still apply on reassignment.

### Submission and pair decision

```mermaid
flowchart TB
    A[On-time result received] --> B[Validate owner, generation,<br/>range coverage, and result]
    B --> C{Individual result<br/>passes validation?}
    C -- No --> D[Reject response; no vote or credit<br/>decrease account Reliability once]
    D --> E{Was the assigned<br/>worker trusted?}
    E -- Yes --> F[Raise critical investigation alert]
    F --> T[Set range to needs_review<br/>reason: trusted_result_invalid]
    E -- No --> R[Recover or escalate under Q2/Q3]
    C -- Yes --> K{Is this the trusted<br/>primary path?}
    K -- Yes --> H[Accept trusted result after required checks<br/>credit once and add 1 Reliability]
    H --> I[Let an already-active verifier finish<br/>without reopening the accepted range]
    I --> I1{Does a valid verifier result<br/>match the trusted result?}
    I1 -- Yes --> I2[Accept as corroboration;<br/>credit verifier and add 1 Reliability]
    I1 -- No --> I3[Keep trusted result;<br/>no verifier credit or positive Reliability;<br/>apply Q7 negative outcome if discrepant]
    K -- No --> J{Other independent result<br/>is valid and available?}
    J -- No --> U[Wait on the other job's<br/>shared assignment-lease loop above]
    U --> L[Compare when its valid result arrives]
    J -- Yes --> M{Both valid results<br/>match canonically?}
    L --> M
    M -- Yes --> N[Accept both results<br/>credit each once; add 1 Reliability<br/>to each accepted account]
    M -- No --> O{Exactly one result<br/>is from a trusted worker?}
    O -- Yes --> P[Accept trusted result verbatim;<br/>credit and add 1 Reliability to it]
    P --> Q[Reject untrusted result;<br/>no credit or positive Reliability;<br/>apply negative rating; no tie-break]
    O -- No --> S[Continue to tie-break flow<br/>both results passed but disagree]
```

### Tie-break and cleanup

```mermaid
flowchart TB
    A[Two individually valid results disagree<br/>no trusted override applies] --> B[Assign tie-break job<br/>to a third distinct account]
    B --> C[Use the shared assignment-lease loop above<br/>for this tie-break job]
    C --> F[Individually validate its<br/>on-time submission]
    F --> V{Tie-break result<br/>passes validation?}
    V -- No --> W[Reject result; decrease Reliability<br/>trusted failure raises critical alert]
    W --> I
    V -- Yes --> G{Two of three completed<br/>valid results agree?}
    G -- Yes --> H[Apply the trusted-result rule<br/>and accept the selected result]
    H --> R[Credit accepted non-outlier jobs;<br/>add 1 Reliability to each accepted<br/>non-outlier job; add 1 agreement bonus<br/>to both matching accounts; subtract 10<br/>from outlier, with no positive point<br/>even if trusted rule selects its answer]
    G -- No --> T{Does Q5 select a trusted<br/>result despite the disagreement?}
    T -- Yes --> U[Accept trusted result under Q5;<br/>credit and add 1 Reliability if it is<br/>not a three-way outlier; negatively<br/>rate discrepant untrusted jobs]
    T -- No --> I[Range needs review<br/>no credit until resolved]
    I --> K[Admin review screen<br/>show all three jobs, results,<br/>and individual validation outcomes]
    K --> N{Which review outcome is selected?}
    N -- Select a passing result --> O[Accept selected result<br/>apply credit and +1 Reliability under Q4]
    N -- Reject all three --> L[Reject all three attempts<br/>no credit]
    L --> P[Queue the same candidate range<br/>for a fresh primary assignment;<br/>retain evidence until dependencies finish]
    P --> J
    R --> J[Cleanup old job evidence<br/>after adjudication and ingestion finish]
    O --> J
    J --> M([Compact range history remains])
```

## Web sequence diagram: immediate parallel replay

The first worker is untrusted, so the server makes a replay job available as soon as it creates the primary assignment. A distinct second worker starts before the primary worker submits. Each on-time submission closes its own assignment lease when received; validation then continues asynchronously without an expiry deadline. The first individually passing result waits for the other active job and receives no Reliability increase yet. When both results pass and match, the pair decision accepts both, then grants each +1 Reliability and its credit. If they disagree and exactly one assignment was trusted, the decision accepts the trusted result, grants that job +1 Reliability and credit, and gives no positive Reliability or credit to the discrepant untrusted result.

```mermaid
sequenceDiagram
    autonumber
    actor Primary as Primary account A
    actor Retry as Retry account B
    participant PrimaryTab as Primary browser tab
    participant RetryTab as Retry browser tab
    participant API as Submission API
    participant Alloc as Range allocator
    participant DB as State store

    Primary->>Alloc: Request candidate range R
    Alloc->>DB: Create and assign primary job J1 to A, trust snapshot=false
    Alloc->>DB: Immediately create replay job J2 in queued state
    Alloc-->>PrimaryTab: Assign J1 with expiry T1

    Retry->>Alloc: Request work
    Alloc->>DB: Assign J2 to distinct account B with expiry T2
    Alloc-->>RetryTab: Assign J2 with expiry T2
    Note over PrimaryTab,Alloc: Each job follows the shared assignment-lease loop above

    par Primary submits first
        PrimaryTab->>API: Submit J1 (API receipt before T1)
        API->>DB: Validate J1 and record individual pass only
        DB-->>API: J1 passed, J2 is still active
        API-->>PrimaryTab: Result accepted for validation, awaiting replay
    and Replay submits second
        RetryTab->>API: Submit J2 (API receipt before T2)
        API->>DB: Validate J2 and record individual pass only
        DB-->>API: J1 and J2 are both valid
        API->>DB: Compare canonical results and accept matching jobs
        API->>DB: Apply each accepted job's credit and +1 Reliability
        API-->>RetryTab: Range accepted
        API-->>PrimaryTab: Range accepted
    end
```

For J1 and J2, use the shared assignment-lease loop above independently. The submission receipt time closes each lease; all validation and pair comparison after that point may take as long as necessary, with no further expiry or reassignment for a submitted job.

If the primary assignee is trusted, the server does not create J2 for routine replay. If an active replay already exists from an earlier untrusted assignment, Q7 covers how that in-flight work interacts with the trusted result. The shared loop governs expiry and reassignment for either job.

## Phase-by-phase behavior and edge cases

### 1. Assign the primary job and choose the assurance path

- Create the job and lease atomically so the range cannot receive duplicate active primary assignments.
- Before granting any new primary, replay, or tie-break assignment, require account Reliability to be at least zero. Skip accounts below zero; do not cancel assignments they already hold.
- Record the account, candidate range, campaign, lease generation, expiry, evaluator version, and assignment role (`primary`, `replay`, or `tie_break`).
- Capture whether the primary assignee is trusted at assignment time. If trusted, do not queue routine replay. If untrusted, atomically create one replay queue job immediately and make it available to a distinct account, while the primary continues processing.
- If the lease expires without a submission, increment the candidate range's current-cycle expiry count and clear the lease. For expiries 1–49, return the same durable primary queue job to `queued`; a later assignment gets a fresh expiry and higher generation. Any account, including the same account, may receive it. The expired lease is not a failed vote.
- On expiry 50 in the current cycle, pause new assignments for the range and set it to `needs_review`. Do not cancel other leases already active; let them submit before their own expiry or return to the queue on expiry. Once active leases have resolved, an administrator may close the range without credit or restart it as a new validation cycle with a fresh primary job. Preserve the prior cycle's exact expiry count and admin decision in compact history.
- If a replay job is already queued or active when the primary is reassigned, keep that same replay job; do not create a duplicate. The primary and replay may then continue concurrently.
- If the service crashes after creating the job but before returning the response, an idempotent retry returns the same assignment while the lease remains valid. It must not create a second primary job.
- If the campaign stops or the range is withdrawn, cancel unsubmitted work and reject late results for the cancelled generation.

### 2. Receive and validate a submission

- Freeze the accepted payload for that job ID and lease generation. A retry with the same submission identity returns the previous outcome.
- Validate the schema, account/job ownership, lease generation, candidate-range bounds, evaluator version, complete processing evidence, and exact accounting invariants.
- On a transient server/evaluator failure, keep the job in `validating` or a retryable processing state; do not classify the worker as failed and do not issue credit.
- On any individually invalid on-time worker result, transition the job to `failed`, reject it with no vote or credit, and decrease the submitting account's Reliability exactly once, regardless of assignment trust status. This does not apply to transient server/evaluator failures.
- If the invalid result came from a trusted worker, also raise a critical investigation alert and set the range to `needs_review` with reason `trusted_result_invalid`; do not accept the response, override it with the other result, or continue automatic tie-break adjudication until the investigation resolves it. Trusted status never bypasses individual validation.
- If the invalid result came from an untrusted worker, let the submission decision choose recovery or review. Repeated invalid results reach `needs_review` under Q2/Q3 rather than being accepted by default. See Q9 for the Reliability decrease amount and policy version.
- Reject a submission received after expiry as no submission at all. The queue job may already have a newer lease, but a submission carrying the old generation cannot be validated or counted. Reject submissions for cancelled, superseded, or terminal jobs as well; they cannot change a newer lease or range decision.

### 3. Process the concurrently queued replay

- For an untrusted primary assignment, create the replay queue job immediately, before waiting for the primary result. Assign it to an account distinct from the primary worker so both jobs can run concurrently.
- If the primary result arrives first, validate and record it, then wait for the active replay result. If the replay result arrives first, validate and retain it while the primary remains active.
- If no submission reaches the server before replay lease expiry, count it toward the range cycle, clear the lease, and keep the replay queue job in `queued`; before expiry 50, assign it with a fresh expiry to a third distinct account. At expiry 50, pause new range assignments under Q2. Once the server receives an on-time submission, expiry no longer applies while that submission is validated.
- If the primary receives no submission before its lease expires while replay is active, return only the primary job to `queued`; leave the replay running. If the primary submission arrived on time and is still being validated, its lease is already closed and it is not requeued. When assigning a replacement primary, exclude any account whose result is already being used as the independent counterpart.
- Expiry creates no validation vote. Keep compact assignment history needed to enforce distinct-account validation and the per-cycle expiry count. At the 50th expiry in that cycle, pause new assignments and escalate under Q2.
- If the replay submits, validate it under the same evaluator version and range definition as the primary. A version mismatch is not an agreement; route to review or issue comparable work under one supported version according to Q1.

### 4. Decide the pair

- If both jobs individually pass and their canonical results match, set the range to `accepted`, mark both jobs `accepted`, and apply each job's credit and +1 Reliability in one idempotent transaction. Do not award either point when the first individual pass is recorded.
- If both jobs pass and their canonical results disagree, first compare their assignment-time trust snapshots. If exactly one worker was trusted, accept that worker's submitted result verbatim, mark the untrusted job rejected, and record one negative rating for that account; do not assign a tie-break. If both workers have the same trust status (both trusted or both untrusted), use the tie-break path.
- If either original job fails individual validation, reject its response and decrease its account's Reliability once, regardless of whether that worker was trusted. A trusted failure also issues a critical investigation alert and moves the range to `needs_review` with reason `trusted_result_invalid`; do not use its result or automatically choose the other worker's result. An untrusted failure contributes no vote or credit and recovery or review follows Q2/Q3. In either case, do not assign a tie-break; a tie-break requires two individually passing, discrepant original results and no trusted-result override. Apply the trusted-result override only to two individually passing, discrepant results.
- Either result may arrive first. Compare only after both required independent results pass validation. A lease with no submission received before expiry is replaced before comparison and is never treated as a disagreeing or failed result; an on-time submission remains eligible for validation afterward. A trusted primary assignment does not create routine replay, though Q7 covers a replay already active from an earlier untrusted assignment.

### 5. Resolve a failed pair

- Assign a tie-break only after two original results have both passed individual validation, disagree, and have no trusted-result override. Assign it to an account distinct from the first two accounts. Each tie-break lease expiry counts toward the range cycle; for expiries 1–49, return the same tie-break queue job to `queued` and assign it with a fresh expiry. At expiry 50, pause new assignments and escalate under Q2; expiry never counts as a vote.
- Individually validate the tie-break submission before adjudicating three results. If it fails, reject it, decrease that account's Reliability once, and do not treat it as a vote or apply three-way agreement/outlier scoring. A trusted tie-break failure also raises a critical investigation alert and sends the range to `needs_review`. Do not assign another tie-break for an invalid result; it is not a valid disagreement or vote.
- Compare up to three completed validation results. A result only counts if it passed individual validation under the same evaluator version.
- If exactly one trusted passing result conflicts with one or more passing untrusted results, accept the trusted result verbatim, reject and negatively rate each discrepant untrusted job, and do not use a majority of untrusted results to overrule it. Only accepted job(s) receive their +1 Reliability and credit; discrepant jobs receive no positive Reliability.
- If a three-way check finds exactly two matching passing results, add 1 agreement Reliability point to each agreeing account and immediately subtract 10 points from the unique outlier account when recording the decision, regardless of trust status or which result is selected under the trusted-result rule. The agreement bonus and outlier penalty are separate from answer selection. An accepted non-outlier job also receives its +1 Reliability once the final decision selects it. The outlier receives no positive point even if the trusted-result rule selects its answer; do not first reward it for individual validity.
- Otherwise, with two matching passing results, accept those matching jobs, reject the outlier if one exists, and credit each accepted job once. If no two agree and no trusted override applied, set the range to `needs_review` and apply no credit. The admin screen shows the three jobs, their accounts, submitted results, and individual validation outcomes. An administrator may select one passing result as the winner, applying credit under Q4, or reject all three attempts, apply no credit, and queue the same candidate range for a fresh primary assignment in a new validation cycle. Keep rejected attempts available while review or dependent ingestion remains open; after resolution, apply Q5 cleanup. Two trusted results that disagree have no single trusted answer and continue through this tie-break/review policy. If no two of the three agree, there is no identified outlier, no agreement bonus, and no -10 penalty.
- Do not automatically run an unbounded number of validations. Q3 sends three completed results without two-result agreement to human review; Q2 pauses new assignments after 50 expired leases in one cycle.
- Majority agreement tolerates one incorrect result. It does not protect against collusion between two accounts; this remains a trust limitation of this policy.

### 6. Apply credit and publish results

- Update each accepted job's credited amount/category/state and the associated account aggregate in one transaction.
- A retry after a crash must observe the persisted decision and not increment the aggregate again.
- Publish winning results only after the range decision reaches `accepted`; retain the validation group and evaluator version as provenance.
- Failed, expired, outlier, cancelled, or unresolved attempts receive no contribution credit. A discrepant untrusted result overridden by a passing trusted result also receives one negative rating, recorded idempotently; Q8 leaves the rating's future trust impact open. Under Q4, each accepted job receives its contribution credit once.

### 7. Mark cleanup eligibility and remove raw payloads

- A job's individual result may be `passed` or `failed` before its range is settled. Do not remove the evidence needed for pair comparison, a replacement replay, tie-break, or review.
- Once the range decision and credit transaction are terminal, mark eligible submitted jobs `cleanup_eligible` as soon as all dependent ingestion/outbox work has ended. For `needs_review`, keep raw results available until an administrator resolves the review. Expired lease data is cleared immediately; the durable queue job remains available for reassignment and does not wait for cleanup of completed evidence.
- Delete bulky receipts and transient lease data in bounded, retry-safe batches. Keep compact job outcomes, accepted/rejected attribution, range-level adjudication, account credit state, evaluator version, and winner provenance.
- If cleanup fails partway through, resume without reopening the job, dropping the compact decision, or applying credit a second time.
- Remove raw receipts as soon as adjudication and ingestion finish (Q5). Keep compact decision evidence and provenance. A documented review hold keeps the required raw evidence until that review is resolved.

## Invariants

- A candidate range receives contribution credit only after a valid trusted result satisfies the trusted assurance policy, two distinct accounts produce passing results that agree under the chosen canonicalization policy, a passing trusted result resolves a discrepancy against a passing untrusted result, or an explicitly authorized review resolves `needs_review`.
- When two passing results disagree and exactly one assignment-time trust snapshot is trusted, accept that trusted worker's submitted result verbatim, reject the untrusted job, record one idempotent negative rating for the untrusted account, and do not assign a tie-break.
- Assign a tie-break only when both original results passed individual validation, disagree, and no trusted-result override applies. An individually invalid result never counts as a vote and never triggers a tie-break. An invalid tie-break submission is rejected and cannot count toward three-way agreement or outlier scoring.
- A trusted assignment's result must pass all individual validation before it can be accepted or used as an override. If it fails, reject it and raise a critical investigation alert; the range enters `needs_review` with no credit until investigated.
- Every individually invalid on-time result decreases the submitting account's Reliability once, whether that assignment was trusted or untrusted. Infrastructure/evaluator failures do not count against the account; the decrease is idempotent per job.
- In a three-result adjudication, passing untrusted results cannot outvote a passing trusted result that disagrees with them; each discrepant untrusted job receives one idempotent negative rating.
- Reliability starts at 5. A result passing its individual checks alone does not change Reliability. Each selected non-outlier job adds 1 point; each account in a two-of-three matching pair receives an additional +1 agreement bonus; and the unique three-way outlier loses 10 points when that decision is recorded, without first receiving a positive point, even if selected under the trusted-result rule. If no two results agree, there is no agreement bonus or outlier penalty. Invalid results still incur the Q9 decrease. These adjustments do not change the trusted-result answer-selection rule and are idempotent per job/decision.
- An indecisive three-way result enters `needs_review` with no credit. Admins can inspect all three jobs and their validation outcomes, select one passing result as the winner, or reject all attempts and restart the same range from a fresh primary assignment. A rejected cycle cannot award credit; retain its evidence under Q5.
- Accounts below 0 Reliability receive no new candidate-range assignments; accounts at 0 remain eligible. Existing assignments are not canceled by crossing below 0.
- The assignment expiry applies only until the server receives a submission. An on-time submission closes the lease; later validation or adjudication time cannot expire or requeue that submitted job.
- An expired assignment lease is never counted as a failed validation result and never earns credit.
- At most one active lease exists for a given queue job role at a time; reassignment keeps the queue-job ID and advances its lease generation.
- One account cannot satisfy two independent validation roles for the same range.
- At most one terminal range decision is applied. Repeated requests, late results, process crashes, and cleanup retries cannot overwrite it or duplicate credit.
- Cleanup removes bulky operational evidence only after no validation, adjudication, review, credit, or ingestion operation depends on it.

## Relationship to existing proposals

- [027 database structure improvements](027-database-structure-improvements.md#q5-how-should-job-validation-and-contribution-credit-work-without-an-award-ledger) records the current Q5/Q7 direction. This proposal expands it into separate job and range state machines and records the accepted policy decisions above.
- [018 browser volunteer search website](018-browser-volunteer-search-website.md) defines the broader assignment and assurance context; this proposal does not replace its campaign completeness or assurance policy decisions.

## Implementation sequencing

1. Implement the accepted Q1–Q9 policies. Set the numeric value for Q9's fixed, versioned invalid-result Reliability decrease as an implementation parameter.
2. Implement explicit job-state and candidate-range-state transitions with guarded, idempotent database updates.
3. Implement lease expiry by returning the persistent queue job to `queued` for expiries 1–49, issuing a fresh expiry on reassignment, rejecting stale generations, enforcing replay account distinctness, and pausing/escalating all range work at expiry 50 in a validation cycle.
4. At primary assignment, create the replay queue job immediately only for an untrusted assignee. Make submission acceptance transactionally inspect both role states, compare results as they become available, and avoid duplicate work.
5. Implement pair comparison, trusted-result override and negative rating, Reliability gains only after terminal acceptance, the three-way agreement bonus and outlier penalty, the below-zero assignment gate, tie-break, admin review and restart, credit application, and public assurance provenance.
6. Implement cleanup eligibility and remove raw receipts as soon as adjudication and ingestion finish, only after all state readers use compact summaries and any admin review is resolved.
7. Add tests and stories for every state and transition, including expiry, stale submissions, an on-time submission whose validation finishes after its former expiry, individually invalid trusted and untrusted results, no positive Reliability while adjudication is pending, +1 Reliability only for each accepted job, +1 agreement bonuses for both matching accounts, the -10 three-way outlier penalty without an earlier positive point, below-zero assignment blocking, idempotent Reliability updates, concurrent submissions, pair mismatch, tie-break, admin selection of a passing result, reject-all restart of the same range, no-majority credit withholding, credit retries, and interrupted cleanup.

## Status

**Status:** Policy decisions accepted; implementation not started<br>
**Created:** 2026-12-09<br>
**Decision carried forward:** Immediately queue one replay for an untrusted primary assignment; reassign that same queued replay job after lease expiry to a third distinct account with a fresh expiry until the 50th expiry in the current validation cycle. At 50 expiries, pause new assignments, allow already-active leases to resolve, then send the range to admin review. An expired lease is not a validation vote.<br>
**Implementation:** Not started
