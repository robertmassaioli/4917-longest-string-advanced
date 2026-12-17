# 041: Native desktop and CLI solver client

## Open questions

None currently identified. All recommendations in the previous review have been accepted and are recorded below.

## Accepted decisions

**Accepted:** The user accepted the remaining recommendations on 2026-12-17. These decisions approve the proposal's direction for implementation; the implementation plan below remains incomplete.

### Q1. Qt 6 desktop UI with shared C++ application core

Use Qt 6 for the desktop UI and share the C++ application core across macOS, Windows, and Linux. Keep the solver, coordinator, protocol library, and CLI buildable without the Qt UI dependency.

### Q2. Website device authorization for desktop and CLI

Add a website device authorization flow that works from both the GUI and a headless CLI. Native clients use scoped, revocable device credentials; they do not copy or reuse browser session cookies.

### Q3. Server-managed allowlist of certified evaluator builds

Allow multiple certified native builds under a campaign semantics revision. The server selects an eligible build during leasing and binds each assignment to that exact evaluator identity. Until capability selection and certification are implemented, native clients must not lease campaign work. Clients must report their actual build identity and must never copy an unrelated build ID.

### Q4. One per-user coordinator with local IPC

Use a per-user background coordinator as the single owner of leases, solver execution, checkpoints, and the submission outbox. The GUI and CLI communicate with it through authenticated local IPC, so status and control operations address the same run and concurrent clients cannot duplicate work.

### Q5. Keep the fixed 24-hour lease for the first release

Do not add lease renewal to the initial native client. Checkpoint locally and resume only while the original assignment and lease remain valid. Stop stale work clearly; do not treat checkpoints as extending a lease or promise credit for a first submission after expiry.

### Q6. Persist the refresh token in a permission-restricted per-user file

**Accepted option:** C. The user accepted this option on 2026-12-17. Store the long-lived refresh credential in a dedicated per-user file with owner-only access controls (for example, mode `0600` on Unix-like systems and a user-only ACL on Windows). Keep short-lived access tokens in memory. Do not store credentials in the SQLite work database, application logs, command output, or repository files. Rotate refresh credentials when the server supports rotation and revoke them on logout.

**Tradeoff:** This supports unattended and headless CLI use without requiring an OS credential service, but filesystem permissions and backups become part of the credential security boundary. The application should warn when it cannot establish restrictive file permissions and refuse to persist the credential in that case.

### Q7. General client framework with one campaign adapter initially

Build reusable client, transport, and orchestration interfaces, but deliver only the longest-program search adapter in the first release. Add another campaign only after its evaluator and result contract are separately defined and tested.

## Status

**Implementation in progress.** The native Qt app and CLI, website device authorization, evaluator certification and lease selection, portable CPU range solver, account-scoped local coordinator, injectable solver/API/clock/storage dependencies, SQLite checkpoints/outbox, retry/recovery/account-isolation tests, and macOS bundle staging are implemented. The macOS client now has an incremental Metal assigned-range adapter, selects it when available, reports the selected solver, and falls back to the portable CPU backend. Metal/CPU conformance tests, a shared canonical-result fixture consumed by native and server tests, and both slice and full 9-nibble benchmarks are recorded. A Linux/macOS/Windows build-and-test workflow is configured. GUI lifecycle verification, successful cross-platform CI runs, signed release artifacts, and update verification remain before this proposal is fully implemented.

**Created:** 2026-12-17

## Summary

Build a native volunteer client that signs into the 4917 website, leases candidate ranges through the existing campaign API, evaluates them with the native C/C++ and platform GPU solvers, and submits canonical results back to the website. Ship a macOS application first, with a command-line mode in the same product for power users and headless machines. Keep the orchestration and protocol portable so Windows and Linux clients can be added without changing server-side ownership rules.

The C++ project already provides a portable machine implementation, a command-line application, and an Apple Metal search executable. The browser client instead runs WebAssembly or WebGPU. The desktop client should reuse native solver code where its evaluator semantics match the campaign, but it must still use the website's authentication, lease, receipt, and validation flow. It must not connect directly to the database or treat local results as accepted until the server returns a receipt.

## Goals

- Let a volunteer authenticate to the website from a desktop UI or CLI without copying browser cookies.
- Request work from the existing campaign lease API and process exactly the assigned candidate range.
- Use a compatible native solver, preferring an eligible accelerated backend while making the active backend visible.
- Report progress and submit complete results using the existing protobuf protocol and account ownership checks.
- Preserve progress safely across interruptions and queue completed submissions while offline.
- Provide a command-line workflow suitable for scripts, remote machines, and users who prefer a terminal.
- Keep UI, transport, job lifecycle, and solver backends independently testable and portable.

## Non-goals

- Replacing the browser volunteer client.
- Bypassing coordinator validation, replay, or trust policies.
- Moving candidate allocation or account authorization into the desktop client.
- Rewriting the C/C++ solvers solely to fit a new UI framework.
- Promising a GPU backend on every operating system or device.

## Existing interfaces and constraints

- The native implementation lives under `c-impl/`. It includes a portable C++17 core, a `4917-cpp` CLI, resumable evaluator interfaces, and an Apple-only `4917-metal-search` target.
- The current C ABI's aggregate search functions support lengths 1–6 (`i4917_search_range`) and 1–8 (`i4917_search_ids`). They return aggregate winner count/first ID, not the complete per-effective-length tie sets required by the website. The resumable C ABI checkpoints one program evaluation; it is not a complete assigned-range checkpoint API. The Metal CLI still provides whole-space searches, while the incremental `MetalRangeSearch` library now handles assigned prefix/suffix intervals, canonical winner buckets, and portable versioned checkpoints. The adapter must continue to be validated against shared server/browser contract fixtures before certification for production use.
- The website allocates work at `POST /api/v1/campaigns/:campaignId/leases` and accepts batches at `POST /api/v1/campaigns/:campaignId/results:batch`. These requests use Protocol Buffers with `application/protobuf`.
- A lease contains the job and campaign IDs, seven-nibble prefix, lease generation/token/expiry, and evaluator identity. A result includes outcome counts and all winner ties by effective program length. The request is not valid merely because a local solver completed: the server checks assignment ownership, lease generation, canonical range semantics, and submission validation.
- Browser account routes still resolve browser sessions and campaign writes still require the matching browser `Origin`. Native device credentials are handled explicitly by the `/api/native/*` routes and the campaign middleware maps their scoped bearer token to the same account authorization checks without treating it as a browser session.
- A complete assigned range contains `2^36 = 68,719,476,736` candidates and currently receives a fixed 24-hour lease. Its interval is `[prefix << 36, (prefix + 1) << 36)`. The final prefix ends at `2^64`, so the native range API needs an explicit domain-end representation or wider endpoint type rather than a wrapped `uint64_t` exclusive endpoint.
- Browser progress/heartbeat messages currently travel from a solver worker to its UI. The inspected campaign HTTP routes and `runs.proto` do not expose client progress upload or lease renewal. Local desktop progress can use the same model without requiring a new server heartbeat endpoint.

These statements are grounded in [`machine.h`](../c-impl/include/4917/machine.h), [`metal_search.mm`](../c-impl/src/metal_search.mm), [`runs.proto`](../shared/proto/longest_string/v1/runs.proto), [`shared/domain.ts`](../shared/domain.ts), and the [campaign routes](../web/local/src/server/http-api/routes/runs.ts), [HTTP middleware](../web/local/src/server/http-api.ts), and [submission implementation](../web/local/src/server/local-service.ts). The implementation status below distinguishes delivered CPU client functionality from the still-missing assigned-range Metal adapter and release hardening.

## User experience

### Desktop application

The desktop app should provide:

- **Sign in:** start device authorization, show the verification URL and code, and display the authorized account.
- **Campaign and work state:** show campaign name, current seven-nibble prefix, lease expiry, allocated ranges, and queued/active/completed counts.
- **Solver status:** show the exact backend in use, such as Metal or C++ CPU, and explain any fallback or incompatibility.
- **Progress:** show candidates checked, percentage, candidates per second, estimated completion in the user's local time, elapsed time, and the time of the most recent solver progress update. Show server connectivity separately; local progress is not evidence of a server heartbeat or lease renewal.
- **Controls:** pause, resume, stop, limit resource use, and choose whether to run while on battery.
- **Receipts:** distinguish completed locally, waiting to upload, received by the server, and validated by the server.
- **Diagnostics:** provide copyable logs that omit tokens and other credentials.

Do not label a result “submitted” or “accepted” until the server responds with the corresponding outcome/receipt.

### Command-line mode

Use one executable with both GUI and CLI entry points. The command names below are illustrative and should be validated against existing binary naming during implementation:

```text
4917-agent login [--no-browser]
4917-agent run --campaign longest-program-search-v1 [--max-ranges N]
4917-agent status [--json]
4917-agent pause
4917-agent resume
4917-agent stop
4917-agent logout
```

`login` should work interactively by opening the system browser or printing the verification URL and code. `run` should provide concise human-readable progress by default, support stable machine-readable JSON status, and return non-zero for configuration, authentication, or fatal solver errors. It should not print secrets. Headless usage should not require a graphical session after authorization.

The existing offline `4917-cpp` commands remain available for local searches and benchmarks. The authenticated `4917-agent run` path is explicitly the website-work mode.

## Proposed architecture

```mermaid
flowchart LR
  UI[Desktop UI] --> App[Shared client coordinator]
  CLI[CLI commands] --> App
  App --> Auth[Device authorization and credential file]
  App --> API[Protobuf campaign API client]
  API --> Web[4917 website and coordinator]
  App --> Store[Local account-scoped job store and outbox]
  App --> Solver[SolverBackend interface]
  Solver --> Core[Portable C++ machine/core]
  Solver --> Metal[macOS Metal backend]
  Solver --> Other[Future platform backends]
```

The shared per-user coordinator owns authentication state, leasing, job lifecycle, progress events, retries, and submission. It is independent of the Qt desktop UI and runs as a per-user background process. The GUI and CLI are two clients of the same authenticated local IPC command/status interface; they must not implement separate lease or upload logic.

The coordinator is the single owner of the local checkpoint, outbox, and active solver. It must hold an exclusive per-user data-store lock and authorize local IPC clients before accepting control commands.

### Solver interface

Define a narrow interface around campaign work rather than exposing Metal or C++ implementation details to the UI:

```text
capabilities() -> supported campaign/evaluator identities and backend metadata
start(assignment, checkpoint?) -> solver session
advance(budget) -> progress | completed canonical result
checkpoint() -> versioned opaque checkpoint
cancel() -> stopped
```

The concrete interface should be idiomatic for the selected implementation language. `advance` must return often enough for cancellation, progress reporting, and lease checks without imposing a fixed five-second or ten-second cadence on solver kernels. Checkpoint compatibility must include solver/checkpoint version and evaluator identity. A range checkpoint must also preserve the next unprocessed subrange, any unfinished exact evaluations, all accumulated outcome counts, and complete winner ties; the existing single-program checkpoint alone is insufficient. A completed GPU chunk is committed atomically to this state so recovery cannot skip or double-count its work.

Initial backend policy:

1. Read the campaign's required evaluator identity and assignment metadata.
2. Select a backend only if its actual evaluator identity is approved for this campaign. The server's evaluator allowlist selects an approved exact `semanticsRevision` and `buildId` during leasing; a client must never copy an unrelated build ID to pass this check.
3. Prefer the configured accelerated backend where compatible (Metal on supported macOS devices).
4. Use the portable exact CPU implementation only when it is also compatible.
5. If no backend qualifies, leave the assignment unprocessed and show a clear error; never submit an approximate or incompatible result.

The first engineering milestone is to expose and benchmark a direct assigned-range native entry point. It must handle the full server-assigned interval, cancellation/progress boundaries, winner ties, canonical counts, and generalization rules required by the campaign. The benchmark must compare it with the existing browser path on equivalent assignments, not with an unrelated search workload.

The accepted initial policy is to select an approved accelerated backend and visibly fall back only to another backend the server recognizes. Implement Q3's server-side certification and capability selection before the client can request native assignments.

Canonical completion requires zero errors and outcome counts whose sum equals the entire assigned interval. Winner collection must apply the campaign's effective-length and retention rules, including the current rule that programs of effective length at least seven with output of 15 characters or fewer are not retained. Native static pruning/generalization accounting must be checked against the campaign's canonical policy; raw standalone search counters and one overall maximum are not a substitute for per-effective-length complete tie sets.

## Authentication and credential handling

Add a website device authorization flow for native clients:

1. The client requests a short-lived device code and displays the verification URL and user code.
2. The user signs into the website in the system browser and approves the named device.
3. The client polls using the device code and receives a revocable, scoped credential after approval.
4. The client exchanges or presents that credential only to the documented campaign API.
5. The user can inspect and revoke authorized devices from account settings.

The token must be account-bound, scoped to campaign worker actions, revocable, and short-lived or refreshable under a documented rotation policy. Follow accepted decision Q6: store the refresh credential in a dedicated per-user file with restrictive permissions, and keep short-lived access tokens in memory. Store only non-secret device metadata in the local job database. Never scrape, copy, or persist the browser's session cookie, and never put tokens in logs, command output, crash reports, URLs, or shell history. If the client cannot enforce owner-only access to the credential file, it must refuse to persist the token.

The server must authenticate the native credential into the same account identity used by lease and submission ownership checks. It must apply the same blocked-account and campaign-availability policy as browser requests. The native-token path should be recognized explicitly before browser-only origin enforcement is applied; simply deleting the `Origin` check or asking native clients to impersonate a browser origin does not establish native authorization. Device credentials must not grant account administration capabilities.

The Q6 file-permission policy must be tested in headless mode on every supported operating system. The client must not fall back to storing credentials in the SQLite job database if file permissions or ACLs cannot be enforced.

## Work lifecycle and persistence

For each assignment, the coordinator should:

1. Request one or more ranges using a stable request ID for retries.
2. Validate campaign ID, prefix, lease generation/token/expiry, evaluator identity, and interval bounds before execution.
3. Persist the assignment under the authenticated account before starting the solver.
4. Run in cancellable chunks and emit local progress updates to the UI/CLI. Use monotonic elapsed time for rates and estimates. Remote progress is optional new server functionality, and must be specified separately if desired; it is not required for the initial client to show live progress.
5. Persist a versioned solver checkpoint at safe boundaries, along with progress and timestamps.
6. On completion, validate the local result shape and write a durable, account-scoped outbox entry with a stable submission ID.
7. Submit through `results:batch`, retry transient network errors idempotently, and record the server outcome/receipt.
8. Request more work only within configured outstanding-work limits.

If the process restarts, resume only when account identity, assignment, lease generation, expiry, evaluator identity, and checkpoint version still match. Otherwise stop the stale execution and ask the server for valid work. Never change the account association of active assignments or queued submissions. Do not claim that heartbeats renew a lease: the current range contract provides no renewal route. A paused assignment still consumes its original lease time.

The accepted first-release recovery policy is to retain checkpoints but resume only while the original lease is valid (see Q5). Lease renewal is out of scope for the initial native client.

The current server rejects a first submission after lease expiry, even if it completed locally before expiry. A queued result therefore cannot be guaranteed credit after a long offline period. Retain the result and rejection reason for inspection instead of retrying a permanent rejection indefinitely or attaching it to a new lease. An identical retry of an already received submission is a different case: the server checks existing receipts/tombstones before expiry and can return the prior outcome after a response was lost. Keep the original assignment, canonical payload, and submission ID stable for that retry. If offline submission beyond expiry or lease renewal becomes a product requirement, add and test a server contract change rather than assuming it exists.

A small local SQLite database is recommended for assignments, checkpoints, and the submission outbox. Use transactions to prevent a crash from marking work complete without preserving its result. Store the refresh credential separately in the restricted per-user credential file specified by Q6. Provide a user-visible way to inspect and clear local data after ensuring there are no unsent results, with clear confirmation before deleting pending submissions.

## API and server changes

Reuse the current campaign protocol where possible. Required work includes:

- Native device authorization, approval, token exchange/refresh, revocation, and account device-management UI.
- A documented native-client authentication mechanism in the shared HTTP API middleware.
- Protobuf serialization and decoding in the native client, generated from the shared `.proto` definitions rather than hand-maintained wire layouts.
- Native-token handling that preserves browser same-origin/CSRF protections and applies the same account and campaign authorization policy.
- An explicit evaluator compatibility policy for native builds: the existing exact assignment/result identity check must remain satisfied without misreporting the native build.
- Optional remote-progress and lease-renewal endpoints only if selected during review. The first client can display progress locally and honor the current fixed lease without either endpoint.
- Integration tests showing that an authorized native device can lease only for its account, cannot submit another account's work, and receives the same canonical validation as the browser client.

No direct database access should be added. Queue policy, lease generation, ownership, accepted receipts, and validation remain server-owned.

## Portability and packaging

Keep platform-specific code behind small adapters:

- **macOS first:** Metal backend where compatible, a permission-restricted per-user credential file as specified by Q6, signed/notarized app packaging, and system-browser login.
- **Windows:** portable C++ CPU solver first, a user-only credential-file ACL as specified by Q6, and a signed installer; add a GPU backend only after an equivalent evaluator implementation and benchmark exist.
- **Linux:** portable C++ CPU solver first, owner-only credential-file permissions as specified by Q6, and documented headless installation. GPU support can be added through a separately validated backend.

The application coordinator and protocol library should build without the desktop UI framework. Package the GUI and CLI from the same application codebase, but allow the CLI-only build to omit GUI dependencies. A platform/backend is advertised to the server only when it has a registered evaluator identity and passes the same conformance suite.

## Implementation plan

Stages should leave a usable, testable result at each boundary.

### Stage 1 — Native assigned-range solver contract

- [x] Specify the exact mapping from the server's seven-nibble prefix and lease interval to native candidate IDs.
- [x] Cover zero/leading-zero prefixes and the final prefix whose exclusive endpoint is `2^64`; do not inherit the standalone CLI's nonzero-leading search-domain shortcut.
- [x] Add a native range API with deterministic output, winner ties, cancellation/progress boundaries, and versioned checkpoints.
- [x] Connect the existing C++/Metal implementations through a `SolverBackend` adapter without duplicating machine semantics.
- [x] Add Metal-versus-portable-CPU conformance coverage for winner ties, outcome accounting, incremental progress, and checkpoint restoration.
- [x] Add a shared canonical-result fixture consumed by native tests and the server/browser result validator, including zero-prefix/final-prefix and retained-winner cases.
- [x] Run a full `2^36` assigned-range benchmark on macOS and record backend, hardware, evaluator identity, throughput, and completion time in `native-client/benchmarks/assigned-range-macos-2026-12-18.md`.

**Exit criteria:** A native executable can process a server-shaped assignment locally and produce a canonical result accepted by the existing validation contract, with no website credentials involved. Backend parity, shared canonical-result fixtures, and the full-range benchmark are complete.

### Stage 2 — Shared client coordinator and CLI

- [x] Add the portable coordinator, protobuf API client, typed campaign models, and injectable solver/API/clock/storage dependencies.
- [x] Implement the command interface and headless CLI mode, including status JSON and clean signal handling.
- [x] Implement the accepted Q4 per-user coordinator and authenticated local IPC model, with local account/data-store locking.
- [x] Add local SQLite schema for account-scoped assignments, checkpoints, and durable submission outbox.
- [x] Exercise the successful lease → solve → submit → receipt lifecycle against a local mock HTTP server and injected deterministic solver.
- [x] Exercise transient upload retry and verify the submission ID stays stable until a server receipt arrives.
- [x] Pause between solver chunks, restart the coordinator, and verify it resumes the persisted progress without taking a second lease.
- [x] Exercise lease expiry and permanent result rejection lifecycle paths against the local mock HTTP API.
- [x] Switch accounts and verify work remains isolated and the original account can still restore its checkpoint.
- [x] Keep offline solver commands in `4917-cpp` independent from authenticated worker mode.

**Exit criteria:** A test account and fake coordinator can run the complete lease → solve → submit lifecycle from a terminal, including interruption and retry tests.

### Stage 3 — Website device authorization

- [x] Design and implement native device-code issuance, user approval, token exchange/rotation, and revocation.
- [x] Add account settings to list and revoke native devices.
- [x] Apply account blocked-state, campaign scope, and ownership authorization to native requests.
- [x] Preserve browser session/origin protections while adding the native-token path, and implement Q3's certified-build selection before native work is leased.
- [x] Document token scopes, expiration, rotation, rate limits, and failure responses.
- [x] Add API security tests for expired, revoked, wrong-account, wrong-campaign, and unauthorized submissions.

**Exit criteria:** CLI authorization works without browser-cookie access, and revoked/expired credentials cannot lease or submit.

### Stage 4 — macOS desktop shell

- [x] Build the Qt 6 desktop UI over the same coordinator and command/status interface as the CLI.
- [x] Add sign-in, the initial campaign adapter, active range, solver backend, progress estimate, pause/resume/stop, and receipt states.
- [x] Add Q6-compliant per-user credential-file handling, macOS `.app` bundle/install support, and documented signing/notarization commands.
- [x] Add a per-user “pause on battery” preference, automatic pause/resume in the coordinator, GUI checkbox, and CLI controls.
- [x] Add a persistent reduced-resource mode that inserts a 40 ms rest between solve chunks, with GUI and CLI controls.
- [ ] Verify desktop navigation, sleep/wake, and logout in the running GUI; coordinator tests cover restart, retry after upload outage, and account switching.

**Exit criteria:** A volunteer can install the macOS app, authorize it, process and submit a range, and see the server receipt without using a terminal.

### Stage 5 — Release hardening and additional platforms

- [x] Implement Unix owner-only permissions and Windows user-only ACL enforcement for credential files; configure the cross-platform CI matrix to exercise these paths.
- [x] Build the headless CLI-only target separately from the GUI in the Linux/macOS/Windows CI matrix.
- [ ] Verify the Windows/Linux CI runs and publish installable CLI-only packages for those platforms.
- [ ] Add a platform solver backend only after semantic conformance and representative-range benchmarks pass.
- [x] Document installation/build, local data and privacy behavior, logout, removal, and current backend/platform support.
- [ ] Add automated release artifacts, signatures/checksums, and update verification.

**Exit criteria:** A second operating system can run the same authenticated lifecycle through the shared coordinator and a registered compatible backend.

## Test strategy and acceptance criteria

### Solver correctness

- Compare native range results against canonical shared fixtures and the server validator for halted, cycled, pruned/generalized, and winning cases.
- Verify exact interval coverage: no omitted IDs, duplicate IDs, or work outside the assigned prefix/range.
- Include `0000000` and `fffffff` prefix boundaries, a single-program chunk, and restart between adjacent chunks; cover the `2^64` exclusive endpoint explicitly.
- Verify all tied winners by effective program length and exact outcome counts.
- Test each backend identity and reject unsupported evaluator identities before solving.
- Test cancellation, checkpoint round trips, corrupted checkpoints, and checkpoints from older solver versions.
- Test the effective-length/15-character retention policy and compare native static/generalized outcome accounting with canonical campaign fixtures.

### API and lifecycle

- Test Protobuf compatibility with the generated web messages and contract fixtures.
- Test stable request IDs on lease retries and stable submission IDs on upload retries.
- Test lease expiry, stale generation, server waiting/exhausted responses, offline completion, server rejection, and resubmission after restart. Distinguish first submission after expiry (rejected) from an idempotent retry of a previously received submission (prior receipt returned).
- Test that changing or logging into another account cannot resume, submit, or reassign the previous account's local work.
- Test revocation and token expiry across lease, progress, and submission calls.

### CLI and desktop

- Test human and JSON status output, graceful SIGINT/SIGTERM, exit codes, pause/resume/stop, and headless authorization.
- Test concurrent GUI/CLI startup, coordinator/data-store locking, authorized local control, and credential-file permission failures.
- Test desktop account switching, system-browser return, sleep/wake, app restart, and pending receipt display.
- Keep GUI tests focused on critical user flows; keep lease, solver, and retry logic in deterministic coordinator tests.

### Performance

- Benchmark a representative full assigned range, not an unrelated short prefix or kernel-only loop.
- Record solver-only throughput separately from end-to-end time including startup, checkpointing, API progress, and submission.
- Compare macOS Metal and portable CPU against browser WebGPU/WASM on the same machine and exact assignment fixtures.
- Report warm-up, range size, evaluator build, GPU/CPU model, OS version, and variance. Do not use benchmark speed alone to choose a backend if results are not semantically equivalent.

The first usable release is accepted when a user can authorize the native client, receive a valid assignment, see which native backend is processing it, observe progress, restart safely during work, and receive a server-side receipt for a complete canonical result. The CLI must complete the same flow without a graphical session after authorization.
