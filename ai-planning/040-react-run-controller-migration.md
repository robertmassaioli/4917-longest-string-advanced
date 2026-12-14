# 040: Move the browser run experience from legacy UI to React

**Status:** Complete — React owns the browser run experience; legacy UI removed
**Created:** 2026-12-14

## Goal

Make React the sole owner of the browser application's run setup and live-run
experience. Today React renders the pages, but a separately loaded `ui.js`
module still owns most run configuration, allocation, worker, upload, schedule,
and lifecycle behavior. React and that module communicate through custom
`window` events and DOM elements. This proposal replaces that split with a
dedicated run controller that exposes state and commands to React.

The migration is incremental and preserves the current server API, lease and
receipt formats, solver behavior, and saved run settings. The result should be
easier to test, safer to change, and independent of loading the legacy UI
script at runtime.

## Current situation

Before this migration, `web/browser/app/src/main.jsx` dynamically imported
`/ui.js` and mirrored its state through custom `p18:*` events. The React live
page used `legacyManaged` rendering while the old module performed the run.
The implementation plan below tracks the replacement of that split runtime.

`web/browser/ui.js` currently mixes several responsibilities:

- Run configuration restoration, persistence, and schedule/deadline rules.
- Run creation and restoration, lease requests, and assignment validation.
- CPU worker setup, solver execution, pause/resume/stop, and progress reporting.
- Receipt creation, durable upload queuing, retries, and submission.
- DOM event handling and updates to controls and status text.

This split makes ownership unclear. A run can be represented independently in
React state and legacy module state, and tests must account for a dynamically
loaded script and its DOM wiring. The React application also relies on the
local service and Vite to make `/ui.js` available even though the page itself
is rendered by React.

## Target architecture

### React owns the UI

React components render all run setup, preflight, and live-run states from
props or a subscribed controller snapshot. Buttons call explicit callbacks;
React does not discover controls with selectors or depend on legacy event
names. The existing views can be incrementally converted rather than
rewritten wholesale.

### A run controller owns orchestration

Add a focused module such as
`web/browser/app/src/controllers/run-controller.js`, exporting
`createRunController(...)`. It follows the existing external-store pattern:

```js
controller.subscribe(listener);
controller.getSnapshot();
await controller.initialize();
await controller.start();
await controller.pause();
await controller.resume();
await controller.stop();
controller.dispose();
```

The controller owns run lifecycle and publishes an immutable snapshot with
configuration, run state, active assignment, selected evaluator, progress,
upload state, schedule state, and actionable errors. Inject fetch, worker,
storage, clock, and timer dependencies so lifecycle behavior can be tested
without a real server or wall-clock waits.

The controller must coordinate existing solver and transport modules rather
than absorb their algorithms. Worker code remains responsible for evaluating
assigned candidates. Shared helpers continue to own candidate-range bounds,
batch planning, canonical result formats, and API serialization.

### Persistence and compatibility

Keep the current saved configuration and pending-upload data readable during
the migration. Define the storage keys and serialized shapes in one place. If a
schema change is necessary, add an explicit versioned migration and preserve
pending receipts; never silently discard queued work. Run state that cannot be
resumed safely should be reported as recoverable or stopped, not reconstructed
as an active run without its lease and worker state.

## Implementation plan

Each stage is independently reviewable and should leave the application
working. Add or update tests in the stage that introduces each behavior.

### Stage 1 — Record current contracts

- [x] Inventory each run-related function and classify it as UI, orchestration,
  pure policy, persistence, transport, or solver execution.
- [x] Record the current local-storage keys and data shapes, run state transitions,
  server request/response contracts, lease ownership checks, receipt formats,
  schedule/deadline semantics, and upload retry behavior.
- [x] Confirm existing characterization coverage for critical contracts and add
  tests where current behavior was not already
  covered. Prefer pure unit tests and controller-level fakes over tests that
  assert implementation details in `ui.js`.
- [x] Capture current user-visible outcomes for start preflight, waiting for work,
  progress, pause/resume/stop, completion, scheduled runs, and upload failures.

**Exit criteria:** Complete. [`web/browser/RUN_CONTROLLER_CONTRACTS.md`](../web/browser/RUN_CONTROLLER_CONTRACTS.md)
records the ownership map, storage/API contracts, and existing characterization
tests that protect behavior before code moves.

### Stage 2 — Extract pure run policies and persistence

- [x] Move run-configuration parsing, validation, defaults, and persistence behind
  reusable functions in focused modules.
- [x] Move schedule and deadline calculation, remaining-time policy, and candidate
  batch planning out of DOM-aware code where they are not already shared.
- [x] Keep old storage keys and serialized formats as the initial read/write
  contract. Add explicit migration tests if a format must change.
- [x] Replace direct reads and writes from UI handlers with calls to these
  functions while `ui.js` remains the active orchestrator.

**Exit criteria:** Complete. Run construction and storage now live in
`web/browser/run-configuration.js` and
`web/browser/run-configuration-storage.js`; run schedule, DST resolution, and
batch policy remain isolated in their existing pure modules. Unit tests cover
the extracted config and storage contracts, and the React configuration
Playwright journeys pass.

### Stage 3 — Build and test the run controller

- [x] Extract lease, status, and result protobuf serialization into the
  reusable `web/browser/run-api.js` transport boundary and add focused tests.
- [x] Implement the external-store interface and an explicit state machine for
  idle, preflight, starting, waiting, running, paused, stopping, completed,
  and failed states.
- [x] Move run creation/restoration, lease acquisition, worker coordination,
  progress aggregation, and evaluator selection into the controller.
- [x] Move pause, resume, stop, and disposal handling into coordinated controller
  commands. Define how commands interact with an in-flight lease, worker
  message, or receipt upload.
- [x] Move durable receipt queuing, retry, and delivery state into controller
  orchestration while reusing existing upload queue and result modules.
- [x] Preserve schedule and deadline behavior and expose the next run decision in
  the snapshot.
- [x] Inject test doubles for network, workers, clock, storage, timers, and browser
  lifecycle events. Keep wake lock acquisition in React, tied to controller
  activity. Ensure disposal terminates workers, listeners, and timers.

**Exit criteria:** Complete. Controller tests cover state transitions, duplicate-start
prevention, lease waiting and retry, assignment validation, worker progress,
pause/resume/stop races, schedule/deadline stops, persistence restoration,
upload retry, and disposal. Tests assert that each receipt is queued and
submitted at most once per existing idempotency contract. See
`web/browser/app/src/controllers/run-controller.test.js`.

### Stage 4 — Connect React run pages to the controller

- [x] Create the controller once at the application boundary and subscribe through
  `useSyncExternalStore`, following the site-controller pattern.
- [x] Keep run configuration in controlled React state with shared persistence;
  pass accepted settings to the controller when a run starts. Keep form-only
  transient values local to React when they do not affect a session.
- [x] Make the React preflight flow call controller commands directly. Resolve or
  cancel the start request through explicit state/actions instead of custom
  `p18:run-preflight` events.
- [x] Render the live run page from the controller snapshot, including the active
  seven-nibble prefix, assignment counts, evaluator name, throughput/ETA,
  work-received state, upload state, and technical details.
- [x] Connect pause, resume, stop, and navigation behavior through props/actions.
  Keep the wake lock associated with active run state and release it on stop,
  completion, failure, and unmount.
- [x] Add React view-integration Playwright journeys for configuration,
  preflight, successful allocation, progress, lifecycle controls, and recovery
  from server/worker errors.

**Exit criteria:** Complete. React ran the volunteer flow with the legacy
module blocked; existing API and solver behavior remains covered by controller,
local-service, and evaluator tests.

### Stage 5 — Remove the legacy runtime bridge

- [x] Delete the dynamic `/ui.js` import and the `p18:*` event listeners and
  dispatches once all consumers use the controller.
- [x] Remove `legacyManaged` rendering branches and any duplicate run state in
  `main.jsx`.
- [x] Remove run-control DOM querying and imperative display updates from the
  application path.
- [x] Stop copying `ui.js` into browser build output and remove it from local
  service static-asset requirements and Vite proxy rules, if no other page
  depends on it.
- [x] Remove the legacy script only after repository-wide search confirms no
  remaining imports or routes use it. Keep shared solver, worker, and API
  modules that remain independently needed.
- [x] Add browser tests that block `/ui.js` and complete React journeys;
  this ensures an accidental runtime dependency cannot return.

**Exit criteria:** Complete. The local runtime returns 404 for `/ui.js`, the
React allocation journey completes with that URL blocked, and no `p18:*` run
events, `legacyManaged` branches, or legacy DOM-owned run controls remain.

### Stage 6 — Full regression and cleanup

- [x] Run focused run-controller and policy/API unit tests, local-service/API
  tests, and the relevant Playwright projects.
- [x] Verify direct local-service serving and Vite preview both work without the
  legacy UI script. Confirm built hashed worker and WASM assets are served by
  the local runtime.
- [x] Verify prior configuration keys remain readable and interrupted runs and
  pending uploads retain their recoverable behavior through controller tests.
- [x] Update developer documentation with React run-controller ownership and
  the test commands. Remove obsolete runtime routes, build copies, and helpers.

**Exit criteria:** Complete. The local-service suite passes (125 tests), the
focused controller/policy/API suite passes (23 tests), and the app plus local
service Playwright projects pass (46 tests). Direct service delivery of the
hashed browser worker/WASM assets is covered by runtime tests. The broader
`test:controllers` command still reports unrelated device-speed/site-controller
failures (2 timing/rate assertions and one 90-second speed recommendation test);
those paths are outside this run-controller migration. The legacy run UI has no
runtime route or dependency.

## Test strategy

Use three layers:

1. **Pure unit tests** for configuration, scheduling, deadlines, range
   planning, serialization, and persistence migration.
2. **Controller tests** with deterministic fakes for requests, workers,
   storage, timers, wake locks, and browser lifecycle events.
3. **Playwright end-to-end tests** for the user-visible run flow against the
   local service, including successful range allocation and accepted result
   submission. Keep WebGPU-specific evaluator tests separate from the general
   UI lifecycle tests so a GPU is not required for normal CI coverage.

Tests should verify observable contracts and final server state, not just that
buttons were clicked or that a worker emitted a message. Include at least one
real allocation journey that proves a signed-in browser receives a valid
candidate range and can submit its completed receipt.

## Risks and mitigations

- **Lifecycle races:** Pause, stop, route changes, worker failure, and upload
  retry can overlap. Serialize controller commands and test race cases with
  deterministic workers and clocks.
- **Lost or duplicated results:** Preserve the durable upload queue and
  idempotency keys. Never delete a pending receipt merely because the UI
  unmounted or a request timed out.
- **Behavior drift while extracting:** Keep each stage small and test existing
  contracts before changing ownership. Do not change solver algorithms or
  server lease policy as part of this migration.
- **Controller becoming a new monolith:** Keep pure policy, persistence,
  transport, upload queue, and evaluator-worker responsibilities in focused
  modules; the controller coordinates them and publishes state.
- **Test environment differences:** Run browser journeys through both the
  local service and Vite proxy configurations where each is supported.

## Out of scope

- Replacing Web Workers, WASM, WebGPU, or candidate-search algorithms.
- Changing lease allocation, result validation, campaign accounting, or
  server APIs.
- Rewriting unrelated account, admin, campaign, or emulator pages.
- Changing product copy or visual design beyond what is needed to render the
  same run state from React.
