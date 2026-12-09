# Proposal 029 flow test inventory

This inventory tracks executable coverage of the accepted state machine in `029-candidate-range-validation-state-machine.md`. It distinguishes direct SQLite business-service tests, application-port and adapter-contract tests, and browser/E2E coverage; those layers cover different portions of the flow.

## Scenario checklist

Each checked item has executable test evidence. An unchecked item names the behavior that still needs direct coverage; nearby coverage is not treated as proof.

### Assignment and trust

- [x] Trusted primary assignment freezes the trust snapshot and does not create a routine replay. [“trust snapshot controls replay creation and assignment trust is frozen”](../../web/local/test/server/candidate-range-validation.test.ts#L21)
- [x] An untrusted primary immediately queues one replay, and the replay must use a distinct account. [“untrusted primary immediately queues one distinct-account replay; agreeing pair credits both once”](../../web/local/test/server/candidate-range-validation.test.ts#L22)
- [ ] At most one active job exists for each range role, including repeated assignment requests and retries. **Gap:** tests cover replay account distinctness and same-job replacement after expiry, but do not directly attempt to create a second concurrently active job for the same role.
- [x] Zero Reliability remains eligible for assignment, while a negative Reliability balance blocks assignment. [“zero reliability remains eligible and below-zero accounts are blocked”](../../web/local/test/server/candidate-range-validation.test.ts#L34)

### Lease and expiry lifecycle

- [x] Expiry before receipt requeues the same job, advances its generation, and fences off the stale submission. [“lease expiry before receipt requeues the same job, advances generation and rejects stale submission”](../../web/local/test/server/candidate-range-validation.test.ts#L23)
- [x] A receipt received on time closes the lease even if validation/adjudication occurs after the lease deadline. [“on-time receipt closes lease even when adjudication follows the old expiry”](../../web/local/test/server/candidate-range-validation.test.ts#L24)
- [x] Expired submissions are rejected and a fresh generation can lease the same complete range. [“expiry permits a new generation and rejects the expired generation as no submission”](../../web/local/test/server/candidate-range-flow.test.ts#L108)
- [x] A tie-break lease expiry counts toward the range cycle and reassigns the same tie-break job. [“tie-break expiry counts toward the range cycle and reassigns the same tie-break job”](../../web/local/test/server/candidate-range-validation.test.ts#L28)
- [x] Expiries across the cycle reach the 50-expiry cap, pause new assignments, and preserve the count in history after admin restart. [“50th expiry pauses assignments and records history across the cycle; admin restart preserves it”](../../web/local/test/server/candidate-range-validation.test.ts#L33)
- [ ] Expiry of primary, replay, and tie-break jobs is verified together against a single shared 50-expiry counter. **Gap:** the 50-expiry test exercises primary jobs and a separate test exercises tie-break expiry; no test crosses roles before reaching the cap.
- [ ] Expiry number 49 still permits reassignment, while expiry number 50 blocks it before any replacement lease is issued. **Gap:** the cap test checks the state after the 50th expiry; it does not assert the boundary behavior at 49 or inspect assignment issuance ordering at 50.

### Submission and individual validation

- [x] Invalid result payloads do not consume the assignment, so a corrected submission can be accepted. [“an invalid individual result leaves its assignment available for a corrected submission”](../../web/local/test/server/candidate-range-flow.test.ts#L83)
- [x] A passing result receipt closes the lease and persists the receipt. [“an on-time submission closes the lease and persists a receipt”](../../web/local/test/server/candidate-range-flow.test.ts#L97)
- [x] Invalid trusted work is penalized once, never votes, and enters critical `trusted_result_invalid` review. [“invalid trusted result is penalized once and goes to critical review without a vote”](../../web/local/test/server/candidate-range-validation.test.ts#L31)
- [x] Invalid untrusted work is penalized and cannot trigger a tie-break vote. [“invalid untrusted results never create tie-break votes; penalty and below-zero assignment gate”](../../web/local/test/server/candidate-range-validation.test.ts#L32)
- [x] An invalid tie-break is penalized and does not count as a third vote. [“invalid tie-break is penalized and cannot count as a vote”](../../web/local/test/server/candidate-range-validation.test.ts#L29)
- [ ] Invalid-result penalty idempotency is asserted by resubmitting/replaying the same invalid result or repeating its validation transition. **Gap:** tests assert the resulting penalty amount and “once” in the trusted case, but do not repeat the invalid-result operation to prove no second penalty/event.
- [ ] Infrastructure or ingestion failure is proven not to apply the worker-invalid Reliability penalty. **Gap:** no Proposal 029 flow test injects an infrastructure failure and inspects Reliability.

### Pair adjudication and trusted override

- [x] Matching passing primary and replay findings accept the range and award both contributors once. [“untrusted primary immediately queues one distinct-account replay; agreeing pair credits both once”](../../web/local/test/server/candidate-range-validation.test.ts#L22)
- [ ] Agreement comparison canonicalizes complete findings, ignores winner-array ordering, and rejects differences in evaluator version, accounting, or tied winner sets. **Gap:** the state-machine test uses identical synthetic finding strings; no flow test directly exercises canonical-result normalization or its disagreement fields.
- [x] Exactly one trusted passing result wins a disagreement, rejects the untrusted result, records a negative outcome, and does not alter Reliability. [“two valid discrepant results use trusted precedence, negative outcome is idempotent”](../../web/local/test/server/candidate-range-validation.test.ts#L26)
- [x] A trusted accepted result does not reopen when an already-active replay finishes; the replay receives no credit. [“a trusted reassignment accepts while an already-active replay can still finish”](../../web/local/test/server/candidate-range-validation.test.ts#L25)
- [ ] No additional replay or tie-break job is created after a trusted result is accepted. **Gap:** the active-replay completion case is covered, but no test requests a new role assignment after acceptance and asserts that no job is created.
- [ ] A negative outcome has explicit repeated-adjudication coverage proving exactly one persisted outcome/trust event. **Gap:** the named test checks resulting range/job/account state, but does not repeat adjudication or inspect a negative-outcome event ledger.
- [ ] If both passing discrepant results have the same trust status (both trusted or both untrusted), tie-break creation is asserted for both branches. **Gap:** a two-untrusted disagreement is covered; a two-trusted disagreement is not.

### Tie-break and three-way results

- [x] Two untrusted passing disagreements create a third job for a distinct account; a two-of-three majority accepts matching work, adds the bonus, and penalizes the outlier. [“two untrusted valid disagreements create a third distinct tie-break; two-of-three bonus and outlier penalty apply once”](../../web/local/test/server/candidate-range-validation.test.ts#L27)
- [x] A valid three-way split enters review without prematurely crediting a result; review evidence remains available. [“indecisive three-way result enters review, evidence is held, admin can select passing job”](../../web/local/test/server/candidate-range-validation.test.ts#L30)
- [ ] Three-way agreement canonicalizes full result payloads and only compares passing results from the same evaluator version. **Gap:** synthetic findings cover vote counts and majority behavior, but not full canonical payloads or evaluator-version mismatch.
- [ ] A two-of-three agreement where the tie-break is the outlier is checked separately from a matching primary/replay pair. **Gap:** the current majority test makes primary and tie-break agree; the other majority shape is not directly exercised.
- [ ] All-three-equal results and the exact Reliability/credit outcome are directly asserted. **Gap:** no test covers unanimous three-way agreement as its own case.

### Admin review, restart, evidence cleanup, and persistence

- [x] Admin may select a passing job; repeating selection does not double-credit, and raw evidence is cleaned only after ingestion completes. [“indecisive three-way result enters review, evidence is held, admin can select passing job”](../../web/local/test/server/candidate-range-validation.test.ts#L30)
- [ ] Admin selection of an invalid or missing job is rejected without changing credit or review state. **Gap:** selection of a passing tie-break is covered; invalid and nonexistent selections are not.
- [ ] Reject-all closes/restarts the range without credit, while preserving prior results and expiry history as required. **Gap:** expiry-cycle restart/history is covered, but reject-all after an indecisive three-way review is not directly tested for zero credit and a fresh primary job.
- [x] Validation state survives closing and reopening the SQLite database. [“LocalDomainService keeps validation state in its SQLite database across reopen”](../../web/local/test/server/candidate-range-validation.test.ts#L36)
- [x] Raw evidence cleanup waits for terminal adjudication and completed ingestion. [“cleanup waits for terminal adjudication and completed ingestion”](../../web/local/test/server/candidate-range-validation.test.ts#L37)
- [x] Raw evidence stays held during admin review and cleanup waits until review and ingestion finish. [“indecisive three-way result enters review, evidence is held, admin can select passing job”](../../web/local/test/server/candidate-range-validation.test.ts#L30)

### Idempotency and reliability accounting

- [x] Accepted pair credit is applied once, including when the same passing job is selected again in admin review. [“untrusted primary immediately queues one distinct-account replay; agreeing pair credits both once”](../../web/local/test/server/candidate-range-validation.test.ts#L22); [“indecisive three-way result enters review, evidence is held, admin can select passing job”](../../web/local/test/server/candidate-range-validation.test.ts#L30)
- [x] Three-way agreement bonus and outlier adjustment apply once. [“two untrusted valid disagreements create a third distinct tie-break; two-of-three bonus and outlier penalty apply once”](../../web/local/test/server/candidate-range-validation.test.ts#L27)
- [ ] Repeated expiry, submission, adjudication, and cleanup requests are each independently checked for idempotency. **Gap:** admin selection and accepted credit have repeated-call assertions, but expiry, submission, adjudication, and cleanup are not all repeated in one or more direct idempotency tests.
- [ ] Reliability event records are inspected to prove there are no duplicate events for passing credit, invalid-result penalties, agreement bonuses, or outlier penalties. **Gap:** account totals are asserted, but event-level uniqueness is not directly inspected by these flow tests.

Implementation parameter: an individually invalid result decreases Reliability by **2 points** under `invalid-result-v1` (for example, the tests start at 5 and assert 3). Q9 fixes the penalty per version; this implementation's current value is 2. A passing result earns 1 Reliability point; a three-way majority adds 1 to each agreeing account and subtracts 10 from the outlier. The Q8 negative outcome is recorded separately and does not change Reliability or trust.

## Implemented test catalog

This catalog names executable cases in the current source tree; it records implemented coverage rather than inferring behavior from the proposal. Line numbers point to the test declaration. The cases below are related to the proposal's validation state machine, candidate-range lease/receipt flow, or its user-facing path, but they do not all exercise the full chart branch.

### Direct SQLite business-service validation cases

`web/local/test/server/candidate-range-validation.test.ts` creates a temporary SQLite database and invokes `LocalDomainService` directly. These are business-service tests, not HTTP, adapter-contract, or browser tests.

| Source | Exact test title | Scope |
| --- | --- | --- |
| [candidate-range-validation.test.ts:21](../../web/local/test/server/candidate-range-validation.test.ts#L21) | `trust snapshot controls replay creation and assignment trust is frozen` | Trusted assignment captures trust and successful primary validation accepts without creating replay. |
| [candidate-range-validation.test.ts:22](../../web/local/test/server/candidate-range-validation.test.ts#L22) | `untrusted primary immediately queues one distinct-account replay; agreeing pair credits both once` | Untrusted primary queues a replay, disallows same-account replay, and matching findings accept and credit both workers. |
| [candidate-range-validation.test.ts:23](../../web/local/test/server/candidate-range-validation.test.ts#L23) | `lease expiry before receipt requeues the same job, advances generation and rejects stale submission` | Pre-receipt expiry requeues the durable job at a newer generation and fences the old submission. |
| [candidate-range-validation.test.ts:24](../../web/local/test/server/candidate-range-validation.test.ts#L24) | `on-time receipt closes lease even when adjudication follows the old expiry` | Receipt received before expiry remains valid and cannot later be expired; this is the timely-receipt branch only. |
| [candidate-range-validation.test.ts:25](../../web/local/test/server/candidate-range-validation.test.ts#L25) | `a trusted reassignment accepts while an already-active replay can still finish` | Trusted reassignment accepts while an in-flight replay may finish without reopening acceptance or receiving credit. |
| [candidate-range-validation.test.ts:26](../../web/local/test/server/candidate-range-validation.test.ts#L26) | `two valid discrepant results use trusted precedence, negative outcome is idempotent` | Trusted result wins a two-result disagreement; the untrusted result is rejected without Reliability loss. |
| [candidate-range-validation.test.ts:27](../../web/local/test/server/candidate-range-validation.test.ts#L27) | `two untrusted valid disagreements create a third distinct tie-break; two-of-three bonus and outlier penalty apply once` | Two untrusted differing findings trigger a distinct third worker; majority adjudication credits the matching pair and penalizes the outlier. |
| [candidate-range-validation.test.ts:28](../../web/local/test/server/candidate-range-validation.test.ts#L28) | `tie-break expiry counts toward the range cycle and reassigns the same tie-break job` | Tie-break expiry increments cycle expiry history and reassigns the same job with a newer generation. |
| [candidate-range-validation.test.ts:29](../../web/local/test/server/candidate-range-validation.test.ts#L29) | `invalid tie-break is penalized and cannot count as a vote` | Invalid tie-break is failed and penalized, leaving only two valid votes and entering review. |
| [candidate-range-validation.test.ts:30](../../web/local/test/server/candidate-range-validation.test.ts#L30) | `indecisive three-way result enters review, evidence is held, admin can select passing job` | Three-way split enters review; admin selection is idempotent, and cleanup waits for ingestion completion. |
| [candidate-range-validation.test.ts:31](../../web/local/test/server/candidate-range-validation.test.ts#L31) | `invalid trusted result is penalized once and goes to critical review without a vote` | Invalid trusted primary is penalized and sent to critical review without voting. |
| [candidate-range-validation.test.ts:32](../../web/local/test/server/candidate-range-validation.test.ts#L32) | `invalid untrusted results never create tie-break votes; penalty and below-zero assignment gate` | Invalid primary does not produce a tie-break vote and checks penalty behavior; the below-zero assignment threshold is separately covered at line 34. |
| [candidate-range-validation.test.ts:33](../../web/local/test/server/candidate-range-validation.test.ts#L33) | `50th expiry pauses assignments and records history across the cycle; admin restart preserves it` | The 50th expiry pauses assignment, records cycle history, and restart preserves the prior cycle record. |
| [candidate-range-validation.test.ts:34](../../web/local/test/server/candidate-range-validation.test.ts#L34) | `zero reliability remains eligible and below-zero accounts are blocked` | Confirms zero remains eligible and a negative Reliability account cannot be assigned. |
| [candidate-range-validation.test.ts:36](../../web/local/test/server/candidate-range-validation.test.ts#L36) | `LocalDomainService keeps validation state in its SQLite database across reopen` | Persists validation assignment state and generation across closing and reopening SQLite. |
| [candidate-range-validation.test.ts:37](../../web/local/test/server/candidate-range-validation.test.ts#L37) | `cleanup waits for terminal adjudication and completed ingestion` | Cleanup retains raw evidence until ingestion is complete after terminal adjudication. |

### Application-port flow and adapter-contract cases

`web/local/test/server/candidate-range-flow.test.ts` exercises the local `ApplicationPort` flow against the local service fixture, including lease, submit, status and receipt behavior. It is not the direct validation-state-machine suite above and does not cover replay/tie-break adjudication.

| Source | Exact test title | Scope |
| --- | --- | --- |
| [candidate-range-flow.test.ts:73](../../web/local/test/server/candidate-range-flow.test.ts#L73) | `the application port assigns exactly one complete candidate range` | Checks alignment, full range width, fixed lease expiry and outstanding status for one lease. |
| [candidate-range-flow.test.ts:83](../../web/local/test/server/candidate-range-flow.test.ts#L83) | `an invalid individual result leaves its assignment available for a corrected submission` | Rejects an invalid report without receipt and accepts a corrected report on the same assignment. |
| [candidate-range-flow.test.ts:97](../../web/local/test/server/candidate-range-flow.test.ts#L97) | `an on-time submission closes the lease and persists a receipt` | Checks the pending-validation receipt and lease closure after timely submission. |
| [candidate-range-flow.test.ts:108](../../web/local/test/server/candidate-range-flow.test.ts#L108) | `expiry permits a new generation and rejects the expired generation as no submission` | Rejects late submission and reissues the same interval at a newer generation. |
| [candidate-range-flow.test.ts:123](../../web/local/test/server/candidate-range-flow.test.ts#L123) | `a timely receipt does not expire while later ingestion waits` | Shows the accepted receipt protects the range while ingestion is pending; this does not test the later validation adjudication branches. |

`coordinator/testing/application-port.contract.ts` registers the following shared contract cases for each adapter factory. These are adapter/contract tests, not SQLite business-service tests; they exercise lease, receipt, paging and run lifecycle behavior, not Proposal 029's trust/replay adjudication state machine.

| Source | Exact test title | Scope |
| --- | --- | --- |
| [application-port.contract.ts:82](../../coordinator/testing/application-port.contract.ts#L82) | `creates an inert run and exposes exact length-16 exclusive-end leases` | Checks inert run creation, an exact full-range lease, exclusive end and the 2^64 boundary. |
| [application-port.contract.ts:102](../../coordinator/testing/application-port.contract.ts#L102) | `pages current outstanding leases with a run-bound cursor and exact counters` | Checks cursor-bound lease pages, non-overlap and authoritative outstanding counters. |
| [application-port.contract.ts:127](../../coordinator/testing/application-port.contract.ts#L127) | `keeps request IDs stable and fences expired generations and duplicate receipts` | Covers idempotent lease IDs, generation fencing, duplicate/conflicting submissions and pending evidence summaries. |
| [application-port.contract.ts:163](../../coordinator/testing/application-port.contract.ts#L163) | `pages receipts and evidence with independent run-bound cursors` | Checks independent receipt/evidence pagination and summary-only evidence. |
| [application-port.contract.ts:193](../../coordinator/testing/application-port.contract.ts#L193) | `bounds new reservations while preserving the fixed lease expiry` | Checks reservation quotas, idempotent original expiry, receipt submission and quota release. |
| [application-port.contract.ts:223](../../coordinator/testing/application-port.contract.ts#L223) | `rejects an expired submission and reissues work with a newer generation` | Rejects an expired report and confirms same-interval reissue at a newer generation. |
| [application-port.contract.ts:240](../../coordinator/testing/application-port.contract.ts#L240) | `gates leases through pause, resume, stop and duration expiry` | Checks run lifecycle gates and reissue after stop; does not cover validation review/restart. |

### Browser and E2E coverage

These tests confirm selected user-facing range behaviors. They are partial flow coverage and do not exercise the full Proposal 029 branch chart (notably replay trust decisions, three-way adjudication, admin validation review and Reliability accounting).

| Source | Exact test title | Scope |
| --- | --- | --- |
| [evaluator.spec.js:551](../../web/browser/e2e/evaluator.spec.js#L551) | `CPU completes a full candidate range with a durable pending-validation receipt` | Browser worker computes and uploads a full range and receives a durable pending-validation receipt; adjudication is outside this case. |
| [evaluator.spec.js:565](../../web/browser/e2e/evaluator.spec.js#L565) | `count mode allocates full candidate ranges and reuses the same guest and run after reload` | Checks whole-range count allocation and guest/run persistence across reload. |
| [evaluator.spec.js:607](../../web/browser/e2e/evaluator.spec.js#L607) | `an active assigned range completes within its lease without renewal requests` | Checks a client finishes an assigned range before lease expiry without renewal. |
| [evaluator.spec.js:1086](../../web/browser/e2e/evaluator.spec.js#L1086) | `stopping before the worker finishes never submits a partial candidate range` | Checks the browser does not submit a partial result when stopped mid-computation. |
| [magic-link-run.spec.js:23](../../web/browser/app/e2e-local/magic-link-run.spec.js#L23) | `magic-link volunteer can complete one candidate run` | Covers account sign-in and one volunteer run end to end; it is not a validation-state-machine test. |
