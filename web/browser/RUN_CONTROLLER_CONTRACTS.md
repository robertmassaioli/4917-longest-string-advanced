# Browser run-controller migration contracts

This inventory records the behavior that the React run controller must retain.
It is intentionally based on the current browser implementation and its tests;
it does not define a new lease or solver protocol.

## Ownership map

| Concern | Current owner | Contract to preserve |
| --- | --- | --- |
| Run configuration fields and validation | React `RunConfigurationView` plus `web/browser/ui.js` | Valid values persist locally; invalid run limits cannot start a run. |
| Configuration storage | `web/browser/ui.js` | Key: `p18-run-configuration-v1`; retain existing serialized fields and legacy fallbacks. |
| Restorable run storage | `web/browser/ui.js` | Key: `p18-browser-solve-run-v3`; legacy key `p18-demo-length-2-run-v2` is migrated on read. |
| Durable receipt storage | `web/browser/upload-queue.js` via `web/browser/ui.js` | A completed receipt survives reload/offline state and is retried with the same submission ID. |
| Authentication | React `createSiteController` and same-origin cookies | Only a signed-in account may request candidate ranges; no guest session is created. |
| Campaign and service configuration | Protobuf API | Campaign metadata comes from `/api/v1/campaigns`; lease limits come from `/api/v1/config`. |
| Run state/status | `web/browser/ui.js` | Run state is restored from saved data and refreshed from `/api/v1/campaigns/{campaignId}`. |
| Allocation | `web/browser/ui.js` | POST `/api/v1/campaigns/{campaignId}/leases`; stable request ID supports recovery after reload. |
| Assignment | server protobuf + `candidate-range.js` helpers | One complete length-16 assignment represents one seven-nibble prefix and its nine-nibble suffix domain. |
| Evaluation | `web/browser/evaluator-worker.js` and worker-pool modules | Exact WASM/WebGPU result semantics, progress, cancellation, deadline, and lease-expiry behavior remain unchanged. |
| Submission | `web/browser/ui.js` + `upload-queue.js` | Completed results are durably queued before network submission; retries preserve identity and cannot submit partial work. |
| Run scheduling | `run-schedule.js` plus `web/browser/ui.js` | Weekly local-time windows, visibility gating, explicit resume, and schedule cancellation retain their current behavior. |
| Wake lock | React `KeepScreenOnControl` | Screen-on behavior follows active-run state and releases after run termination. |

## Existing behavior coverage

The following tests are the baseline characterization suite. Keep them passing
through migration, then move assertions away from legacy implementation details
only when the equivalent React/controller behavior is covered.

| Contract | Existing coverage |
| --- | --- |
| Signed-in gate, campaign setup, and no automatic work | `web/browser/app/e2e/volunteer.spec.js` |
| Speed-test preflight and safe batch before run creation | `web/browser/app/e2e/volunteer.spec.js` |
| Run configuration save/restore, run-until choices, and schedule controls | `web/browser/app/e2e/volunteer.spec.js`; `web/browser/e2e/evaluator.spec.js`; `web/browser/solve-config.test.js`; `web/browser/run-schedule.test.js`; `web/browser/local-time-resolver.test.js` |
| Real signed-in allocation, full-range worker result, and accepted receipt | `web/browser/app/e2e-local/magic-link-run.spec.js`; `web/browser/e2e/evaluator.spec.js` |
| Multiworker range partitioning and one complete submission | `web/browser/app/e2e/volunteer.spec.js` |
| Batching and immediate submission behavior | `web/browser/e2e/evaluator.spec.js` |
| Waiting, pause/resume, hidden-page pause, expiry, and stop without partial submission | `web/browser/e2e/evaluator.spec.js`; `web/browser/app/e2e/volunteer.spec.js` |
| Lost acknowledgement, reload, offline queue, reconnect, and idempotent retry | `web/browser/e2e/evaluator.spec.js` |
| WebGPU/WASM differential semantics | `web/browser/e2e/evaluator.spec.js` `@webgpu` cases and worker unit tests |

## API and persistence notes

- Campaign APIs use protobuf request and response bodies with same-origin
  credentials. The existing endpoints and message types are defined in
  `web/browser/protobuf-api.js`.
- The run-level storage record contains the run ID, campaign, state, selected
  backend/worker settings, allowance and expiry settings, local completion
  count, outstanding request identity, active/pending assignments, and batch
  upload metadata. It is not itself proof that a lease is still valid; restore
  refreshes status and checks each lease expiry before retrying work.
- The upload queue stores the complete submission payload, including
  submission ID, assignment lease/evaluator identity, and canonical result.
  Clear a record only after a matching durable server acknowledgement.
- A browser page becoming hidden requests cancellation at an evaluator slice
  boundary. Returning to visibility does not auto-resume a manual run.
- Schedule mode runs only in its selected local-time window while the page is
  visible. It pauses outside that window and checks again on its schedule
  interval.

## Migration rule

Do not change a contract in this inventory merely to simplify the React
controller. If a deliberate behavior change becomes necessary, update this map,
add focused tests, and document the user-visible change in the migration
proposal before landing it.
