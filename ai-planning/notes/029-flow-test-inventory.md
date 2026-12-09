# Proposal 029 flow test inventory

These direct SQLite business-service scenarios cover the accepted state machine in `029-candidate-range-validation-state-machine.md`. They call `CandidateRangeValidationService` directly; no HTTP server or browser is involved.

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
