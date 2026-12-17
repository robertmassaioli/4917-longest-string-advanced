# Proposal 029 flow test inventory

This inventory tracks executable coverage of the accepted state machine in `029-candidate-range-validation-state-machine.md`. It distinguishes direct SQLite business-service tests, application-port and adapter-contract tests, and browser/E2E coverage; those layers cover different portions of the flow.

## Scenario checklist

Each checked item has executable test evidence. An unchecked item names the behavior that still needs direct coverage; nearby coverage is not treated as proof.

### Assignment and trust

- [x] Trusted primary assignment freezes the trust snapshot and does not create a routine replay; a second replay assignment cannot be created. [“trusted primary freezes its trust snapshot and makes a two-trusted replay pair unreachable”](../../web/local/test/server/candidate-range-validation.test.ts#L49)
- [x] The HTTP lease flow refreshes a stale validation-account trust mirror from account authorization, skips range replay for a trusted primary, and observes a later trust revocation. [“candidate leases use current account trust and trusted primaries do not queue range replay”](../../web/local/test/server/admin-api.test.ts#L233)
- [x] An untrusted primary immediately queues one replay, and the replay must use a distinct account. [“untrusted primary immediately queues one distinct-account replay; agreeing pair credits both once”](../../web/local/test/server/candidate-range-validation.test.ts#L50)
- [x] At most one active job exists for each range role, including repeated assignment requests and retries; an expired job is reissued in place. [“one active job per role is reassigned in place and accepted ranges create no later jobs”](../../web/local/test/server/candidate-range-validation.test.ts#L67)
- [x] Zero Reliability remains eligible for assignment, while a negative Reliability balance blocks assignment. [“zero reliability remains eligible and below-zero accounts are blocked”](../../web/local/test/server/candidate-range-validation.test.ts#L62)

### Lease and expiry lifecycle

- [x] Expiry before receipt requeues the same job, advances its generation, and fences off the stale submission. [“lease expiry before receipt requeues the same job, advances generation and rejects stale submission”](../../web/local/test/server/candidate-range-validation.test.ts#L51)
- [x] A receipt received on time closes the lease even if validation/adjudication occurs after the lease deadline. [“on-time receipt closes lease even when adjudication follows the old expiry”](../../web/local/test/server/candidate-range-validation.test.ts#L52)
- [x] Expired submissions are rejected and a fresh generation can lease the same complete range. [“expiry permits a new generation and rejects the expired generation as no submission”](../../web/local/test/server/candidate-range-flow.test.ts#L108)
- [x] A tie-break lease expiry counts toward the range cycle and reassigns the same tie-break job. [“tie-break expiry counts toward the range cycle and reassigns the same tie-break job”](../../web/local/test/server/candidate-range-validation.test.ts#L56)
- [x] Expiries across the cycle reach the 50-expiry cap, pause new assignments, and preserve the count in history after admin restart. [“50th expiry pauses assignments and records history across the cycle; admin restart preserves it”](../../web/local/test/server/candidate-range-validation.test.ts#L61)
- [x] Expiry of primary, replay, and tie-break jobs increments the same range-cycle counter. [“primary, replay and tie-break expiries share the same cycle counter”](../../web/local/test/server/candidate-range-validation.test.ts#L87)
- [x] Expiry number 49 still permits reassignment, while a replay expiry at number 50 moves the range to review and blocks replay reassignment before its generation advances. [“expiry 49 permits reassignment and replay expiry 50 blocks the next assignment”](../../web/local/test/server/candidate-range-validation.test.ts#L107)

### Submission and individual validation

- [x] Invalid result payloads do not consume the assignment, so a corrected submission can be accepted. [“an invalid individual result leaves its assignment available for a corrected submission”](../../web/local/test/server/candidate-range-flow.test.ts#L83)
- [x] A passing result receipt closes the lease and persists the receipt. [“an on-time submission closes the lease and persists a receipt”](../../web/local/test/server/candidate-range-flow.test.ts#L97)
- [x] Invalid trusted work is penalized once, never votes, and enters critical `trusted_result_invalid` review. [“invalid trusted result is penalized once and goes to critical review without a vote”](../../web/local/test/server/candidate-range-validation.test.ts#L59)
- [x] Invalid untrusted work is penalized and cannot trigger a tie-break vote. [“invalid untrusted results never create tie-break votes; penalty and below-zero assignment gate”](../../web/local/test/server/candidate-range-validation.test.ts#L60)
- [x] An invalid tie-break is penalized and does not count as a third vote. [“invalid tie-break is penalized and cannot count as a vote”](../../web/local/test/server/candidate-range-validation.test.ts#L57)
- [x] An identical invalid-result retry does not repeat the Reliability penalty or event; a conflicting retry is rejected. [“invalid result penalty is idempotent when the same failed submission is retried”](../../web/local/test/server/candidate-range-validation.test.ts#L132)
- [x] A validation persistence failure rolls back without applying the worker-invalid Reliability penalty. [“validation persistence failure rolls back without applying a worker-invalid penalty”](../../web/local/test/server/candidate-range-validation.test.ts#L145)

### Pair adjudication and trusted override

- [x] Matching passing primary and replay findings accept the range and award both contributors once. [“untrusted primary immediately queues one distinct-account replay; agreeing pair credits both once”](../../web/local/test/server/candidate-range-validation.test.ts#L50)
- [x] Agreement comparison canonicalizes complete findings, ignores winner-array ordering and per-job identity, and distinguishes campaign, assigned range, evaluator, accounting, score, and complete tied-winner differences. [“canonical range findings ignore worker identity and winner order but retain all result fields”](../../web/local/test/server/candidate-range-validation.test.ts#L160)
- [x] Exactly one trusted passing result wins a disagreement, rejects the untrusted result, records a negative outcome, and does not alter Reliability. [“two valid discrepant results use trusted precedence, negative outcome is idempotent”](../../web/local/test/server/candidate-range-validation.test.ts#L54)
- [x] A trusted accepted result does not reopen when an already-active replay finishes; the replay receives no credit. [“a trusted reassignment accepts while an already-active replay can still finish”](../../web/local/test/server/candidate-range-validation.test.ts#L53)
- [x] No additional replay or tie-break job is created after a trusted result is accepted. [“an accepted trusted result cannot create a new replay or tie-break job”](../../web/local/test/server/candidate-range-validation.test.ts#L201)
- [x] Replaying a trusted-override result re-runs adjudication safely and leaves exactly one persisted negative-outcome event. [“reliability and negative-outcome event records are unique and carry the exact deltas”](../../web/local/test/server/candidate-range-validation.test.ts#L322)
- [x] The trust-snapshot rules cover all reachable disagreement cases: untrusted/untrusted disagreements create a tie-break; a trusted primary has no replay; and trusted/untrusted disagreement accepts the trusted result. A two-trusted replay pair is unreachable because trusted primary assignment does not enqueue a replay. [“trusted primary freezes its trust snapshot and makes a two-trusted replay pair unreachable”](../../web/local/test/server/candidate-range-validation.test.ts#L49); [“two untrusted valid disagreements create a third distinct tie-break; two-of-three bonus and outlier penalty apply once”](../../web/local/test/server/candidate-range-validation.test.ts#L55); [“two valid discrepant results use trusted precedence, negative outcome is idempotent”](../../web/local/test/server/candidate-range-validation.test.ts#L54)

### Tie-break and three-way results

- [x] Two untrusted passing disagreements create a third job for a distinct account; a two-of-three majority accepts matching work, adds the bonus, and penalizes the outlier. [“two untrusted valid disagreements create a third distinct tie-break; two-of-three bonus and outlier penalty apply once”](../../web/local/test/server/candidate-range-validation.test.ts#L55)
- [x] A valid three-way split enters review without prematurely crediting a result; review evidence remains available. [“indecisive three-way result enters review, evidence is held, admin can select passing job”](../../web/local/test/server/candidate-range-validation.test.ts#L58)
- [x] Three-way votes use canonical full findings, including evaluator version; reports from different builds cannot agree, and a same-build tie-break resolves the pair. [“findings from different evaluator builds do not agree; same-build tie-break resolves the pair”](../../web/local/test/server/candidate-range-validation.test.ts#L186)
- [x] Both reachable two-of-three shapes are checked: primary/tie-break agreement and replay/tie-break agreement, with the third job as outlier. [“a replay and tie-break agreement is accepted with the primary as the outlier”](../../web/local/test/server/candidate-range-validation.test.ts#L211); [“two untrusted valid disagreements create a third distinct tie-break; two-of-three bonus and outlier penalty apply once”](../../web/local/test/server/candidate-range-validation.test.ts#L55)
- [x] When primary and replay findings are equal, the range is accepted and credited before a tie-break can be assigned; thus an all-three-equal tie-break result is unreachable. [“matching primary and replay results accept before any third equal result can be assigned”](../../web/local/test/server/candidate-range-validation.test.ts#L228)

### Admin review, restart, evidence cleanup, and persistence

- [x] Admin may select a passing job; repeating selection does not double-credit, and raw evidence is cleaned only after ingestion completes. [“indecisive three-way result enters review, evidence is held, admin can select passing job”](../../web/local/test/server/candidate-range-validation.test.ts#L58)
- [x] Admin selection of an invalid, missing, or other-range job is rejected without changing credit or review state. [“admin rejects missing, invalid, and cross-range selections without changing review”](../../web/local/test/server/candidate-range-validation.test.ts#L241)
- [x] Reject-all after an indecisive three-way review restarts the range without credit, preserves prior results and expiry history, and queues a fresh primary job. [“reject-all after an indecisive tie-break preserves evidence and expiry history then queues a fresh primary”](../../web/local/test/server/candidate-range-validation.test.ts#L265)
- [x] Validation state survives closing and reopening the SQLite database. [“LocalDomainService keeps validation state in its SQLite database across reopen”](../../web/local/test/server/candidate-range-validation.test.ts#L64)
- [x] Raw evidence cleanup waits for terminal adjudication and completed ingestion. [“cleanup waits for terminal adjudication and completed ingestion”](../../web/local/test/server/candidate-range-validation.test.ts#L65)
- [x] Raw evidence stays held during admin review and cleanup waits until review and ingestion finish. [“indecisive three-way result enters review, evidence is held, admin can select passing job”](../../web/local/test/server/candidate-range-validation.test.ts#L58)

### Idempotency and reliability accounting

- [x] Accepted pair credit is applied once, including when the same passing job is selected again in admin review. [“untrusted primary immediately queues one distinct-account replay; agreeing pair credits both once”](../../web/local/test/server/candidate-range-validation.test.ts#L50); [“indecisive three-way result enters review, evidence is held, admin can select passing job”](../../web/local/test/server/candidate-range-validation.test.ts#L58)
- [x] Three-way agreement bonus and outlier adjustment apply once. [“two untrusted valid disagreements create a third distinct tie-break; two-of-three bonus and outlier penalty apply once”](../../web/local/test/server/candidate-range-validation.test.ts#L55)
- [x] Repeated expiry, identical submission, adjudication, admin selection, and cleanup calls do not repeat effects; conflicting submissions are rejected. [“duplicate expiry, submission, adjudication and cleanup calls do not repeat effects”](../../web/local/test/server/candidate-range-validation.test.ts#L300)
- [x] SQLite Reliability and negative-outcome events are inspected for unique keys, expected policy versions, and exact deltas for passing credit, invalid penalties, agreement bonuses, negative outcomes, and outlier penalties. [“reliability and negative-outcome event records are unique and carry the exact deltas”](../../web/local/test/server/candidate-range-validation.test.ts#L322)

Implementation parameter: an individually invalid result decreases Reliability by **1 point** under `credit-reliability-v1` (for example, the tests start at 5 and assert 4). A result that passes individual validation earns no Reliability until adjudication accepts it. An accepted job earns 1 point; a three-way majority adds a separate 1 point to each agreeing account and subtracts 10 from the outlier without an earlier positive point. The Q8 negative outcome is recorded separately and does not change Reliability or trust.

## Implemented test catalog

This catalog names executable cases in the current source tree; it records implemented coverage rather than inferring behavior from the proposal. Line numbers point to the test declaration. The cases below are related to the proposal's validation state machine, candidate-range lease/receipt flow, or its user-facing path, but they do not all exercise the full chart branch.

### Direct SQLite business-service validation cases

`web/local/test/server/candidate-range-validation.test.ts` creates a temporary SQLite database and invokes `LocalDomainService` directly. These are business-service tests, not HTTP, adapter-contract, or browser tests.

| Source | Exact test title |
| --- | --- |
| [candidate-range-validation.test.ts:49](../../web/local/test/server/candidate-range-validation.test.ts#L49) | `trusted primary freezes its trust snapshot and makes a two-trusted replay pair unreachable` |
| [candidate-range-validation.test.ts:50](../../web/local/test/server/candidate-range-validation.test.ts#L50) | `untrusted primary immediately queues one distinct-account replay; agreeing pair credits both once` |
| [candidate-range-validation.test.ts:51](../../web/local/test/server/candidate-range-validation.test.ts#L51) | `lease expiry before receipt requeues the same job, advances generation and rejects stale submission` |
| [candidate-range-validation.test.ts:52](../../web/local/test/server/candidate-range-validation.test.ts#L52) | `on-time receipt closes lease even when adjudication follows the old expiry` |
| [candidate-range-validation.test.ts:53](../../web/local/test/server/candidate-range-validation.test.ts#L53) | `a trusted reassignment accepts while an already-active replay can still finish` |
| [candidate-range-validation.test.ts:54](../../web/local/test/server/candidate-range-validation.test.ts#L54) | `two valid discrepant results use trusted precedence, negative outcome is idempotent` |
| [candidate-range-validation.test.ts:55](../../web/local/test/server/candidate-range-validation.test.ts#L55) | `two untrusted valid disagreements create a third distinct tie-break; two-of-three bonus and outlier penalty apply once` |
| [candidate-range-validation.test.ts:56](../../web/local/test/server/candidate-range-validation.test.ts#L56) | `tie-break expiry counts toward the range cycle and reassigns the same tie-break job` |
| [candidate-range-validation.test.ts:57](../../web/local/test/server/candidate-range-validation.test.ts#L57) | `invalid tie-break is penalized and cannot count as a vote` |
| [candidate-range-validation.test.ts:58](../../web/local/test/server/candidate-range-validation.test.ts#L58) | `indecisive three-way result enters review, evidence is held, admin can select passing job` |
| [candidate-range-validation.test.ts:59](../../web/local/test/server/candidate-range-validation.test.ts#L59) | `invalid trusted result is penalized once and goes to critical review without a vote` |
| [candidate-range-validation.test.ts:60](../../web/local/test/server/candidate-range-validation.test.ts#L60) | `invalid untrusted results never create tie-break votes; penalty and below-zero assignment gate` |
| [candidate-range-validation.test.ts:61](../../web/local/test/server/candidate-range-validation.test.ts#L61) | `50th expiry pauses assignments and records history across the cycle; admin restart preserves it` |
| [candidate-range-validation.test.ts:62](../../web/local/test/server/candidate-range-validation.test.ts#L62) | `zero reliability remains eligible and below-zero accounts are blocked` |
| [candidate-range-validation.test.ts:64](../../web/local/test/server/candidate-range-validation.test.ts#L64) | `LocalDomainService keeps validation state in its SQLite database across reopen` |
| [candidate-range-validation.test.ts:65](../../web/local/test/server/candidate-range-validation.test.ts#L65) | `cleanup waits for terminal adjudication and completed ingestion` |
| [candidate-range-validation.test.ts:67](../../web/local/test/server/candidate-range-validation.test.ts#L67) | `one active job per role is reassigned in place and accepted ranges create no later jobs` |
| [candidate-range-validation.test.ts:87](../../web/local/test/server/candidate-range-validation.test.ts#L87) | `primary, replay and tie-break expiries share the same cycle counter` |
| [candidate-range-validation.test.ts:107](../../web/local/test/server/candidate-range-validation.test.ts#L107) | `expiry 49 permits reassignment and replay expiry 50 blocks the next assignment` |
| [candidate-range-validation.test.ts:132](../../web/local/test/server/candidate-range-validation.test.ts#L132) | `invalid result penalty is idempotent when the same failed submission is retried` |
| [candidate-range-validation.test.ts:145](../../web/local/test/server/candidate-range-validation.test.ts#L145) | `validation persistence failure rolls back without applying a worker-invalid penalty` |
| [candidate-range-validation.test.ts:160](../../web/local/test/server/candidate-range-validation.test.ts#L160) | `canonical range findings ignore worker identity and winner order but retain all result fields` |
| [candidate-range-validation.test.ts:186](../../web/local/test/server/candidate-range-validation.test.ts#L186) | `findings from different evaluator builds do not agree; same-build tie-break resolves the pair` |
| [candidate-range-validation.test.ts:201](../../web/local/test/server/candidate-range-validation.test.ts#L201) | `an accepted trusted result cannot create a new replay or tie-break job` |
| [candidate-range-validation.test.ts:211](../../web/local/test/server/candidate-range-validation.test.ts#L211) | `a replay and tie-break agreement is accepted with the primary as the outlier` |
| [candidate-range-validation.test.ts:228](../../web/local/test/server/candidate-range-validation.test.ts#L228) | `matching primary and replay results accept before any third equal result can be assigned` |
| [candidate-range-validation.test.ts:241](../../web/local/test/server/candidate-range-validation.test.ts#L241) | `admin rejects missing, invalid, and cross-range selections without changing review` |
| [candidate-range-validation.test.ts:265](../../web/local/test/server/candidate-range-validation.test.ts#L265) | `reject-all after an indecisive tie-break preserves evidence and expiry history then queues a fresh primary` |
| [candidate-range-validation.test.ts:300](../../web/local/test/server/candidate-range-validation.test.ts#L300) | `duplicate expiry, submission, adjudication and cleanup calls do not repeat effects` |
| [candidate-range-validation.test.ts:322](../../web/local/test/server/candidate-range-validation.test.ts#L322) | `reliability and negative-outcome event records are unique and carry the exact deltas` |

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
