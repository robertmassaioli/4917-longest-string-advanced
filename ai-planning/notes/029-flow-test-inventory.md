# Proposal 029 flow test inventory

This inventory tracks executable coverage of the accepted state machine in `029-candidate-range-validation-state-machine.md`. It distinguishes direct SQLite business-service tests, application-port and adapter-contract tests, and browser/E2E coverage; those layers cover different portions of the flow.

| Flow / decision | Scenarios |
| --- | --- |
| Initial assignment and trust snapshot | Trusted primary has no replay; untrusted primary creates exactly one replay immediately; replay and tie-break require distinct accounts; Reliability below zero blocks a new lease while zero remains eligible. |
| Lease loop (Q2, Q6) | Expiry before submission requeues the same durable job with a fresh generation; expiry after submission is impossible; stale-generation/late submissions are rejected; expiry counts span roles; expiry 50 pauses new work and records the cycle. |
| Submission and individual validation (Q9) | Passing results gain one Reliability point exactly once; invalid results lose the fixed versioned penalty once and never vote; trusted invalids enter investigation review; infrastructure failure is outside worker-invalid penalty behavior. |
| Pair adjudication (Q1, Q7, Q8) | Canonically equal findings accept both and credit both once; exactly one trusted passing result wins disagreement with one negative outcome and no tie-break; active verifier may finish after trusted acceptance without reopening it. |
| Three-way adjudication | Two-of-three agreement accepts matching jobs, adds the agreement bonus and subtracts ten from the outlier; no majority enters review without credit or outlier adjustment; invalid tie-break cannot count as a vote. |
| Admin review (Q3, Q5) | Select only a passing result; reject-all gives no credit and restarts the same range in a new cycle while preserving prior expiry history; raw evidence is held during review and cleanup waits for ingestion completion. |
| Idempotency (Q4) | Repeated expiry/submission/adjudication/admin/cleanup requests cannot double-credit or duplicate Reliability events. |

Implementation parameter: invalid-result penalty is 2 Reliability points under `invalid-result-v1`; Q9 leaves the numeric weight to implementation. Negative outcomes under Q8 are recorded separately and do not alter Reliability or trust.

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
