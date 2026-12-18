# 042: Native app end-to-end testing

## Open questions

### Q1. Which server environment should be the pull-request end-to-end authority?

**Why it matters:** A test can pass while checking only injected coordinator logic, or fail unpredictably because it depends on a shared development database. We need to choose which system provides the repeatable end-to-end contract for routine changes.

**Worked example:** A lease response changes its protobuf field or the server starts rejecting a native result. Existing coordinator tests can still pass if their fake server returns the old expected response. A shared dev server might catch the mismatch, but a concurrent developer run could consume the fixture assignment first.

**Options:**

- **A — Deterministic loopback campaign server:** Run a disposable local HTTP server that implements the actual device authorization, lease, result submission, and receipt protocol. Use an isolated test account, generated evaluator identity, temporary local data, and a tiny deterministic assignment. This is repeatable and fast, but it does not prove deployment configuration or production database behavior.
- **B — Ephemeral full web service:** Start the real web service and a temporary database for each CI run, seed a native test account and campaign, and exercise the native client against them. This tests the service and persistence integration too, at higher setup and maintenance cost.
- **C — Shared staging service:** Use a dedicated staging campaign and account. This exercises deployment configuration but introduces shared state, network dependency, and cleanup/coordination work.

**Recommendation: A — Deterministic loopback campaign server.** It makes protocol, client, persistence, and retry regressions blocking and reproducible. Keep a smaller B-style deployment integration as a separate scheduled check if CI can provision the service stack reliably; do not make a shared mutable staging account the only gate.

### Q2. How should the test suite drive the Qt window?

**Why it matters:** Coordinator tests prove lifecycle behavior, but they do not prove that users can complete those actions through the desktop application or see the resulting state.

**Worked example:** The coordinator may receive a receipt correctly while the window continues to display “processing,” or the Sign in button could stop starting device authorization after a UI refactor. Current tests would not detect either failure.

**Options:**

- **A — Qt Test widget automation:** Extract the window from `gui-main.cpp` into a testable component, give important controls stable `objectName` and accessible labels, and drive it with Qt Test using an offscreen platform where possible. This is cross-platform and directly observes Qt state, but does not fully reproduce the operating system's browser launch or packaging behavior.
- **B — OS accessibility automation:** Drive the packaged app with macOS Accessibility/AppleScript, Windows UI Automation, and Linux AT-SPI. This tests the actual window manager and app bundle more closely, but requires separate automation and maintenance on each platform.
- **C — Manual GUI checklist only:** Keep automated checks at the coordinator/API layer and ask a person to exercise sign-in, work, controls, and receipt display before release. This has low initial engineering cost but makes regressions slow to discover and hard to reproduce.

**Recommendation: A — Qt Test widget automation, with a short manual release smoke check.** It gives fast feedback on the app's main user flows without making every pull request depend on fragile screen coordinates. Add OS accessibility automation only where Qt Test cannot cover system integration, such as browser handoff and packaged app startup.

### Q3. Which GPU workloads should block routine CI?

**Why it matters:** Metal correctness needs real hardware, while the full nine-nibble assignment takes several minutes and is sensitive to machine load. Treating those workloads alike would either slow every change or leave GPU behavior untested.

**Worked example:** A shader change can break cycle classification but pass CPU-only CI. Conversely, making every pull request run the 68.7B-candidate benchmark would add over five minutes on a quiet M4 Pro and could become much slower on a busy shared runner.

**Options:**

- **A — Small Metal conformance on macOS CI; full assignment scheduled or manual:** Run the GPU/CPU fixture suite on a macOS runner with Metal, and run the full `2^36` assignment on demand or nightly under the repository-wide GPU lock. This balances fast correctness feedback with representative performance measurements.
- **B — Full GPU assignment on every pull request:** Catch full-run performance and completion regressions immediately, at the cost of longer CI and more machine variance.
- **C — GPU checks only on a developer's machine:** Avoids specialized CI infrastructure but makes GPU regressions dependent on manual discipline.

**Recommendation: A — Small Metal conformance on macOS CI; full assignment scheduled or manual.** The existing exact range conformance test already exercises Metal against the CPU reference, and a full-range benchmark is useful as a performance gate without being needed for every UI or protocol change.

## Status

Proposed test strategy. Recommendations above are for review; none have been accepted yet.

**Created:** 2026-12-18

## Summary

Add an end-to-end test layer for the Qt desktop client and CLI that verifies the user-visible path from device authorization through range processing to a server receipt. Keep the default test deterministic and local, then add platform-specific GPU and deployment checks at appropriate cadence. A full campaign assignment is not required for every test: the harness should issue a deliberately small, known interval and assert exact coverage and canonical outcomes.

## Current coverage and gap

The repository already has native tests for credential-file permissions, protobuf API behavior, coordinator lifecycle, retry/recovery, account isolation, shared canonical-result fixtures, and Metal-versus-CPU range conformance. The current lifecycle tests use an in-process mock HTTP server and injected solver. They establish important component contracts, but they do not launch the built GUI or CLI and exercise one joined user journey through device-code approval, IPC, the on-disk SQLite store, real solver selection, HTTP submission, and a visible receipt.

The native GUI also has no Qt widget or process-level UI test target. Proposal 041 explicitly leaves desktop navigation, sleep/wake, and logout verification incomplete. This proposal closes that gap without replacing the focused unit and component tests.

## Goals

- Verify a user can authorize the native app, start a run, receive a range, process it, submit the result, and see the server receipt.
- Verify the built CLI and Qt app control the same per-user coordinator and do not duplicate work.
- Cover the local persistent state, authentication boundaries, evaluator identity, result contract, and retry behavior in one repeatable scenario.
- Keep pull-request checks bounded, deterministic, and isolated from production data.
- Exercise Metal on actual Apple hardware and keep the full-range benchmark available as a separate performance check.
- Capture enough diagnostic evidence to explain a failure without exposing credentials.

## Non-goals

- Running a complete campaign or changing production campaign data as part of routine CI.
- Replacing unit tests for the coordinator, API client, credential store, solver, or server routes.
- Treating a local solver completion as accepted work before a server receipt is returned.
- Requiring screen-coordinate automation for routine UI tests.
- Making benchmark speed a correctness assertion across different machines.

## Proposed testing architecture

```mermaid
flowchart LR
  Test[Native E2E harness] --> GUI[4917-desktop]
  Test --> CLI[4917-agent]
  GUI --> IPC[Per-user local IPC]
  CLI --> IPC
  IPC --> Coord[Real coordinator process]
  Coord --> Store[Temporary credential file and SQLite store]
  Coord --> Solver[Real selected solver backend]
  Coord --> API[Loopback campaign server]
  API --> Contract[Protocol and campaign result assertions]
  GUI --> QtTest[Qt Test user interactions and visible state]
```

The harness starts an ephemeral HTTP server bound to loopback and a temporary application-data directory. It implements the server's real native-device and campaign protocol endpoints, using generated protobuf messages and the same campaign fixture data as the existing server/native contract tests. It issues a single, small assignment whose expected result is known, and returns a real-shaped receipt only after validating the submitted protobuf request.

The test starts the actual `4917-agent` daemon process. The Qt window and CLI issue commands through the production local IPC implementation. The real credential store, SQLite coordinator store, solver factory, checkpoint format, protobuf serialization, and HTTP API client remain enabled. The test server may use a deterministic approval hook to complete device-code authorization, but it must exercise the production token exchange and scoped bearer-token path. The hook is available only in the loopback test process and cannot be selected by a production build or normal GUI setting.

The solver uses the selected production backend for the assigned fixture. On Metal-capable macOS runners, this is Metal; on other systems, it is the portable CPU solver. The fixture stays small enough for routine CI. Separate solver conformance tests continue to compare the entire fixture result with the reference evaluator.

## End-to-end scenarios

### Primary happy path

1. Start the loopback campaign server and temporary data directories.
2. Launch the built Qt app and provide the loopback server URL.
3. Start native device authorization, approve the generated user code in the test server, exchange the code for a scoped credential, and verify the account is shown in the app.
4. Click **Run**. Verify the app starts the coordinator and the coordinator makes one lease request with the actual evaluator identity.
5. Return an assignment for a small known interval, including prefix, lease generation/token/expiry, and evaluator identity.
6. Verify the selected backend, prefix, progress, and processing state appear in the Qt window.
7. Wait for the real solver to complete the interval. The loopback server parses the protobuf submission and checks interval coverage, winner ties, outcome totals, retention rules, stable submission ID, and evaluator identity.
8. Return a received receipt and verify the window changes from local completion/upload state to a server-received state.
9. Query status through the CLI and verify it reports the same coordinator account, last receipt, solver backend, and completed assignment.
10. Stop the run, close the app, and verify the harness can clean up its coordinator process and temporary files.

### Recovery and retry

- Interrupt after one or more solver chunks, restart the app/coordinator, and verify it resumes the same account's checkpoint without requesting a duplicate lease.
- Return HTTP 503 for the first result upload and a receipt for the retry. Verify the submission ID is unchanged and the server accepts the result once.
- Return a permanent rejection and verify the app displays a rejected/error state without claiming a receipt.
- Expire the lease before first submission and verify the stale result is not presented as accepted.
- Simulate an app crash while the coordinator remains active, then reconnect the GUI and CLI and verify both show the coordinator's actual state.

### Authorization, evaluator, and account boundaries

- Deny device approval, expire the device code, revoke the native device, and verify that authorization failures do not start a run or submit a result.
- Change the local evaluator build ID or semantics revision and verify the lease request uses that actual identity and rejects an assignment bound to an incompatible evaluator.
- Sign in as account B after account A has saved work. Verify B cannot see, resume, submit, or clear A's checkpoint or outbox entry.
- Verify secrets do not appear in GUI text, CLI output, test logs, process arguments, or captured HTTP diagnostics.
- Verify credential file owner-only permissions and ensure the test leaves no persistent credentials in the developer's normal profile.

### UI state and control checks

Use Qt Test to exercise visible and keyboard-accessible controls. Cover sign-in pending/authorized/failed states; run, pause, resume, and stop; battery and reduced-resource settings; offline/reconnecting state; active prefix/backend/progress; upload pending; receipt received; rejected result; and coordinator unavailable. Assertions should check semantic widget state and accessible text, not pixel positions.

The Qt UI should expose stable object names and accessibility names for controls and status fields. Tests should avoid fragile assertions on exact layout geometry or platform font rendering. A separate visual review can check appearance at representative window sizes.

## Test options and cadence

| Test layer | What it proves | Cadence | Main tradeoff |
| --- | --- | --- | --- |
| Existing unit and component tests | Protocol, solver, coordinator, credential store, retry, recovery, and account isolation | Every pull request | Fast and focused, but not a launched app journey |
| Loopback process-level E2E | Actual CLI, coordinator process, IPC, SQLite, solver, HTTP protocol, receipt, and retry | Every pull request | Requires a stable harness and test-only device-approval hook |
| Qt Test GUI flow | User-facing Qt controls and visible lifecycle state | Every pull request on GUI-capable CI | Tests Qt behavior, not every OS shell integration detail |
| Metal conformance | Exact GPU solver parity on real Apple hardware | Every macOS pull request or required macOS CI gate | Requires a Metal-capable runner and serialized GPU access |
| Full nine-nibble performance run | Representative full assignment throughput, errors, and outcome totals | Nightly, release candidate, or manual | Several minutes and hardware-load variance |
| Deployed staging smoke | Real deployed auth, TLS, certification, database, and service integration | Before release or scheduled | Requires isolated staging fixtures and controlled cleanup |
| Manual OS integration checklist | Browser handoff, sleep/wake, packaging, accessibility, install/uninstall | Release candidate on each supported OS | Human time and less repeatability |

## Implementation plan

### Stage 1 — E2E harness and isolated server fixture

- Add a native E2E test executable/script that starts a loopback campaign server and temporary data roots.
- Reuse generated protobufs and shared canonical fixtures; add only the minimal server behaviors required by the native public API.
- Add a deterministic test-only device approval mechanism that still uses the real device-token exchange and production authorization code.
- Add process helpers with bounded startup/teardown, captured stdout/stderr, and secret redaction.
- Ensure all tests use isolated account IDs, evaluator IDs, sockets, and temporary directories.

### Stage 2 — Process-level lifecycle test

- Launch the built CLI daemon as a child process and drive it through the production local IPC protocol.
- Run the assigned range through the real selected backend and submit the real protobuf result.
- Assert exact assignment coverage, canonical result contents, stable submission identity, and returned receipt.
- Add transient failure, stale lease, rejection, crash/restart, and cross-account fixtures.
- Register the test with CTest and make it work on macOS, Linux, and Windows where local IPC and GUI targets are supported.

### Stage 3 — Testable Qt shell and GUI flow

- Refactor the window construction out of `gui-main.cpp` into a `MainWindow` component without moving coordinator/API logic into the UI.
- Give buttons, fields, and status components stable object/accessibility names.
- Add a Qt Test target that starts the GUI with the loopback server and temporary test profile.
- Exercise device authorization, start/pause/resume/stop, progress/backend display, errors, and receipt visibility.
- Preserve one manual check for external browser handoff because Qt's offscreen test platform cannot fully reproduce platform browser integration.

### Stage 4 — CI gates and GPU serialization

- Run the process E2E and Qt Test suite on each supported operating system in CI.
- Run Metal conformance only on a macOS runner with Metal, using the repository-wide GPU lock so browser WebGPU and native Metal jobs cannot overlap on the same machine.
- Keep CPU-only targets available on CI platforms where Qt GUI or Metal is unavailable, and report a skipped GPU test distinctly from a pass.
- Schedule or manually trigger the full 68,719,476,736-candidate assignment; preserve JSON output and compare correctness totals, not a universal fixed speed threshold.

### Stage 5 — Staging and release acceptance

- Provision a dedicated test campaign and test account on staging; never use an ordinary volunteer's assignment as a fixture.
- Verify HTTPS device authorization, evaluator certification, successful lease, real solver selection, submission, receipt, and revocation.
- Complete manual startup, browser handoff, sleep/wake, app restart, logout, and uninstall checks on macOS before the first release; repeat platform-relevant checks for Windows/Linux packages.
- Archive version/build identity, OS and hardware details, sanitized logs, server request IDs, canonical response, and receipt for each release run.

## Acceptance criteria

- A pull request runs the deterministic process-level happy path and the critical GUI flow without accessing the production campaign or developer credentials.
- The loopback server confirms the native app submits exactly one canonical result for the issued interval and returns a receipt that becomes visible in both GUI and CLI status.
- Retry and restart tests prove no duplicate lease, skipped interval, double-counted candidate, or changed submission ID.
- Account switching and credential-permission tests prove data and credentials remain isolated.
- GUI state clearly distinguishes processing locally, upload pending, receipt received, validation pending, rejected, paused, and stopped.
- On Metal CI, exact GPU conformance agrees with the portable reference with zero errors and no CPU candidate fallback.
- The full-range performance run is separately recorded with candidate count, elapsed time, throughput, backend, hardware, evaluator identity, and outcome totals.
- Staging acceptance proves the deployed native authentication, certification, database, and result-receipt path without relying on the loopback test server.

## Why the shipped UI differs from the mockup

The HTML file [`native-desktop-solver-mockup.html`](native-desktop-solver-mockup.html) is a visual prototype, not a Qt implementation or a shared component library. Its navigation clicks and run controls are local JavaScript mock interactions; the preview does not connect to the coordinator or server.

The actual window in `native-client/src/gui-main.cpp` is currently a small functional shell built directly in `main()` with a single `QVBoxLayout`, a server URL field, labels, a progress bar, checkboxes, and buttons. It has no sidebar, page navigation, card-based layout, chart, custom color system, brand assets, or styling that maps the HTML design tokens to Qt widgets. Its layout is fixed to a 720×620 initial size and stacks controls vertically. The implementation plan marked the functional desktop shell complete before visual parity with the mockup was an acceptance criterion; the remaining GUI verification item is also unchecked.

So the difference is an implementation-scope gap, not a Qt rendering defect: engineering completed the authenticated workflow shell and prioritized the coordinator, solver, and protocol. The mockup was not translated into a product UI. The E2E work proposed here can make functional behavior verifiable, but visual parity needs a separate UI implementation task with its own screenshot review and design acceptance criteria.
