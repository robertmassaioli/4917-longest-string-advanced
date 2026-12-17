# 041: Native desktop and CLI solver client

## Open questions

### Q1. Which UI framework should the first desktop application use?

**Why it matters:** The first release targets macOS, but the application should be extendable to Windows and Linux without rewriting authentication, job orchestration, or the solver integration.

**Worked example:** A macOS volunteer installs the app, signs into the website, and starts a native Metal search. If the app is built only around macOS UI APIs, a later Windows client must either recreate the workflow or share less code than planned.

**Options:**

- **A — Qt 6 UI with a shared C++ application core:** one desktop UI codebase can target macOS, Windows, and Linux and call the solver directly; it adds framework and packaging work to the macOS app.
- **B — SwiftUI first, then separate platform UIs:** strongest macOS conventions initially, but multiplies UI and integration work as other operating systems are added.
- **C — Tauri UI with a native C++ sidecar:** shares a web UI, but introduces a process boundary and sidecar packaging and lifecycle concerns.

**Recommendation: A — Qt 6 UI with a shared C++ application core.** It best fits the explicit cross-platform goal and existing C++ solver. Keep the coordinator and CLI buildable without Qt; the tradeoff is adopting a larger UI framework for the macOS-first release.

### Q2. How should desktop and headless CLI users authorize the client?

**Why it matters:** The current website uses account sessions designed for browser requests. A native client must authenticate without asking users to copy browser cookies or save passwords in plain text.

**Worked example:** A user runs `4917-agent login` on a remote machine without a desktop browser. If authorization requires a local callback or browser cookie, the user cannot safely complete sign-in there.

**Options:**

- **A — Website device authorization flow:** the client displays a short code and verification URL; the server issues a scoped, revocable device credential after approval. It works for GUI and headless CLI but requires new website/API support.
- **B — Loopback OAuth authorization with PKCE:** the system browser returns to a local callback. It is a standard native-app flow, but awkward on headless machines and requires callback handling and website provider configuration.
- **C — Manually copied API token:** simple to automate, but a durable secret can leak through terminals, shell history, or configuration files.

**Recommendation: A — Website device authorization flow.** It supports both app and headless CLI sign-in without borrowing browser cookies. It requires server work, and its token persistence policy is a separate decision in Q6.

### Q3. How should the server authorize different native evaluator builds for one campaign?

**Why it matters:** The current validator requires an exact `semanticsRevision` and `buildId` match with the assignment. A native build cannot safely process work assigned for a different build unless the server explicitly defines which evaluator identities are accepted.

**Worked example:** A campaign assignment names the browser evaluator build, but a Mac volunteer has a separately compiled Metal binary. If the client changes or copies the build ID, the server loses the ability to distinguish what actually ran; if it reports its real build ID, the current validator rejects the result.

**Options:**

- **A — One campaign per exact evaluator build:** keep the current exact-match rule and provision separate work pools/build identities; this is easiest to validate but fragments campaign capacity and reporting.
- **B — Server-managed allowlist of certified builds per semantics revision:** lease work only to a client build on the allowlist and bind each assignment to that exact build; this adds capability negotiation and certification policy.
- **C — One shared build ID across distinct native binaries:** simplify assignment selection, but the identifier would no longer accurately identify the evaluator artifact unless the build system can genuinely guarantee one reproducible evaluator identity.

**Recommendation: B — Server-managed allowlist of certified builds per semantics revision.** It allows one campaign to serve multiple platforms while preserving exact build reporting. The cost is server-side negotiation and a conformance/release process; until that exists, native workers must not lease campaign work.

### Q4. Should GUI and CLI controls manage a shared background coordinator or only their own foreground run?

**Why it matters:** Commands such as `status`, `pause`, `resume`, and `stop` imply control of work that may be running in another process. Without one ownership model, the GUI and CLI could race on checkpoints, uploads, or GPU use.

**Worked example:** A user starts `4917-agent run` in a terminal, then opens the desktop app and clicks Pause. Under a foreground-only design, it is unclear whether the button can control the CLI process.

**Options:**

- **A — Foreground-only execution:** each `run` command or GUI session owns its worker; other processes can read saved status but cannot control the active run. This is simpler and avoids a local service, but limits cross-process control.
- **B — Per-user background coordinator with local IPC:** one coordinator owns leases, solver, checkpoint, and outbox; GUI and CLI send status/control commands to it. This gives consistent controls but adds service lifecycle, IPC authentication, and installation work.

**Recommendation: B — Per-user background coordinator with local IPC.** It makes the same status and control commands work from the GUI and CLI and prevents duplicate workers from consuming one local checkpoint. The additional service/IPC complexity must be isolated behind a small, authenticated local interface.

### Q5. How should interrupted work behave when the current 24-hour lease expires?

**Why it matters:** The server currently issues fixed 24-hour leases, has no renewal route, and rejects a first submission after expiry. A checkpoint alone cannot extend ownership of an assignment.

**Worked example:** A laptop is paused or offline overnight with a partially processed range. On restart, the checkpoint still exists but the lease may have expired, and completing/uploading that old range may not earn credit.

**Options:**

- **A — Keep the fixed lease for the first release:** checkpoint locally, resume only while the original lease is valid, and stop stale work with a clear status. This avoids a server lease-policy change but can waste progress after long interruptions.
- **B — Add explicit lease renewal before native launch:** define renewal authorization, cadence, limits, and expiry behavior server-side. This supports longer work but expands the server protocol and abuse/availability surface.
- **C — Do not checkpoint ranges:** stop the worker on exit and request fresh work next time. This keeps recovery simple but wastes all progress on restart.

**Recommendation: A — Keep the fixed lease for the first release.** The 24-hour contract is concrete and avoids coupling app launch to a new renewal service. If measured native completion or expected user pauses make 24 hours insufficient, choose B before enabling that backend; never treat local checkpoints as a lease extension.

### Q6. What credential persistence should be supported when the OS secret store is unavailable?

**Why it matters:** Native device credentials should survive normal restarts, but a headless machine or stripped-down Linux install may not have an unlocked credential store. Silently writing tokens into the job database would weaken the security model.

**Worked example:** A user authorizes a worker on a headless Linux host with no Secret Service. If the client silently stores its refresh token beside checkpoints, anyone who can read the SQLite file can reuse the account credential.

**Options:**

- **A — Require an OS credential store for persistent login:** fail clearly if unavailable; allow a one-process ephemeral credential only when explicitly requested. This is safest by default but requires users to configure a vault or reauthorize.
- **B — Allow an encrypted credential file protected by a user passphrase:** supports headless persistence but adds key derivation, recovery, and unattended-start complexity.
- **C — Store a refresh token in a permission-restricted local file:** easiest for automation, but a file permission error or backup can expose a durable credential.

**Recommendation: A — Require an OS credential store for persistent login.** It keeps the security rule simple across platforms; explicit ephemeral mode still supports one-shot headless use without persisting a secret.

### Q7. How broad should the first campaign adapter be?

**Why it matters:** The coordinator and protocol can be reusable, while solver result rules remain campaign-specific. Supporting several campaigns initially increases the number of result contracts to certify.

**Worked example:** The first release either proves one end-to-end native worker for the existing longest-program search, or ships generic abstractions and multiple solver adapters before any one assignment path is validated.

**Options:**

- **A — General client framework, one campaign adapter initially:** keeps the first solver and validation surface testable while preserving extension points.
- **B — General framework and several campaign adapters at launch:** demonstrates reuse early but expands initial integration and certification work.
- **C — One-campaign app with campaign-specific transport and UI:** minimizes abstraction initially but makes later campaigns require structural changes.

**Recommendation: A — General client framework, one campaign adapter initially.** It validates the shared architecture against the user's concrete need while keeping campaign metadata and solver execution behind explicit interfaces.

## Status

**Proposed.** This document describes a design for review; none of the recommendations above are accepted implementation decisions yet.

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
- The current C ABI's aggregate search functions support lengths 1–6 (`i4917_search_range`) and 1–8 (`i4917_search_ids`). They return aggregate winner count/first ID, not the complete per-effective-length tie sets required by the website. The resumable C ABI checkpoints one program evaluation; it is not a complete assigned-range checkpoint API. The existing Metal CLI accepts a full declared length or one program, but does not expose a server-prefix/range option and its JSON summary is not a canonical campaign submission. A new range adapter and result collector are required; wrapping the current CLI output is insufficient.
- The website allocates work at `POST /api/v1/campaigns/:campaignId/leases` and accepts batches at `POST /api/v1/campaigns/:campaignId/results:batch`. These requests use Protocol Buffers with `application/protobuf`.
- A lease contains the job and campaign IDs, seven-nibble prefix, lease generation/token/expiry, and evaluator identity. A result includes outcome counts and all winner ties by effective program length. The request is not valid merely because a local solver completed: the server checks assignment ownership, lease generation, canonical range semantics, and submission validation.
- The current account routes resolve browser account sessions, and the local HTTP API requires a matching `Origin` for campaign writes. There is no native bearer-token path in this middleware. Native authentication must be added explicitly while preserving the browser's session and same-origin protections.
- A complete assigned range contains `2^36 = 68,719,476,736` candidates and currently receives a fixed 24-hour lease. Its interval is `[prefix << 36, (prefix + 1) << 36)`. The final prefix ends at `2^64`, so the native range API needs an explicit domain-end representation or wider endpoint type rather than a wrapped `uint64_t` exclusive endpoint.
- Browser progress/heartbeat messages currently travel from a solver worker to its UI. The inspected campaign HTTP routes and `runs.proto` do not expose client progress upload or lease renewal. Local desktop progress can use the same model without requiring a new server heartbeat endpoint.

These statements are grounded in [`machine.h`](../c-impl/include/4917/machine.h), [`metal_search.mm`](../c-impl/src/metal_search.mm), [`runs.proto`](../shared/proto/longest_string/v1/runs.proto), [`shared/domain.ts`](../shared/domain.ts), and the [campaign routes](../web/local/src/server/http-api/routes/runs.ts), [HTTP middleware](../web/local/src/server/http-api.ts), and [submission implementation](../web/local/src/server/local-service.ts). The native client, device credentials, range checkpoints, and platform packages described below are proposed additions.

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
  App --> Auth[Device authorization and credential store]
  App --> API[Protobuf campaign API client]
  API --> Web[4917 website and coordinator]
  App --> Store[Local account-scoped job store and outbox]
  App --> Solver[SolverBackend interface]
  Solver --> Core[Portable C++ machine/core]
  Solver --> Metal[macOS Metal backend]
  Solver --> Other[Future platform backends]
```

The shared coordinator owns authentication state, leasing, job lifecycle, progress events, retries, and submission. It is independent of the desktop UI and can run in a headless CLI process. The UI and CLI are two clients of the same command/status interface; they must not implement separate lease or upload logic.

Whether the coordinator is a foreground process or a per-user service is unresolved (see Q4). Whichever option is selected, concurrent GUI/CLI processes must not consume the same checkpoint/outbox or compete for the same GPU silently.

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
2. Select a backend only if its actual evaluator identity is approved for this campaign. The current result validator requires an exact `semanticsRevision` and `buildId` match with the assignment; there is no native capability negotiation or compatible-build allowlist yet. The server's identity policy is unresolved (see Q3). A client must not copy an unrelated build ID merely to pass this check.
3. Prefer the configured accelerated backend where compatible (Metal on supported macOS devices).
4. Use the portable exact CPU implementation only when it is also compatible.
5. If no backend qualifies, leave the assignment unprocessed and show a clear error; never submit an approximate or incompatible result.

The first engineering milestone is to expose and benchmark a direct assigned-range native entry point. It must handle the full server-assigned interval, cancellation/progress boundaries, winner ties, canonical counts, and generalization rules required by the campaign. The benchmark must compare it with the existing browser path on equivalent assignments, not with an unrelated search workload.

The proposed initial policy is to select an approved accelerated backend and visibly fall back only to another backend the server recognizes. The exact build identity policy must be settled under Q3 before the client can request native assignments.

Canonical completion requires zero errors and outcome counts whose sum equals the entire assigned interval. Winner collection must apply the campaign's effective-length and retention rules, including the current rule that programs of effective length at least seven with output of 15 characters or fewer are not retained. Native static pruning/generalization accounting must be checked against the campaign's canonical policy; raw standalone search counters and one overall maximum are not a substitute for per-effective-length complete tie sets.

## Authentication and credential handling

Add a website device authorization flow for native clients:

1. The client requests a short-lived device code and displays the verification URL and user code.
2. The user signs into the website in the system browser and approves the named device.
3. The client polls using the device code and receives a revocable, scoped credential after approval.
4. The client exchanges or presents that credential only to the documented campaign API.
5. The user can inspect and revoke authorized devices from account settings.

The token must be account-bound, scoped to campaign worker actions, revocable, and short-lived or refreshable under a documented rotation policy. Store it using the operating system credential store. Store only non-secret device metadata in the local job database. Never scrape, copy, or persist the browser's session cookie, and never put tokens in logs, command output, crash reports, URLs, or shell history.

Persistent credential storage and behavior when a secret store is unavailable are open choices (see Q6). The recommendation is to fail closed for persistence while allowing an explicit process-only credential mode.

The server must authenticate the native credential into the same account identity used by lease and submission ownership checks. It must apply the same blocked-account and campaign-availability policy as browser requests. The native-token path should be recognized explicitly before browser-only origin enforcement is applied; simply deleting the `Origin` check or asking native clients to impersonate a browser origin does not establish native authorization. Device credentials must not grant account administration capabilities.

Credential-store availability must be tested in headless mode. On machines without an available OS secret store, the client needs an explicit supported login policy (for example, an ephemeral credential for that process); it must not silently save the token to the SQLite job database. The token lifetime/refresh policy and this headless behavior remain decisions for the authentication design.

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

The recommended first-release recovery policy is to retain checkpoints but resume only while the original lease is valid (see Q5). Adding lease renewal remains a separate server-side decision.

The current server rejects a first submission after lease expiry, even if it completed locally before expiry. A queued result therefore cannot be guaranteed credit after a long offline period. Retain the result and rejection reason for inspection instead of retrying a permanent rejection indefinitely or attaching it to a new lease. An identical retry of an already received submission is a different case: the server checks existing receipts/tombstones before expiry and can return the prior outcome after a response was lost. Keep the original assignment, canonical payload, and submission ID stable for that retry. If offline submission beyond expiry or lease renewal becomes a product requirement, add and test a server contract change rather than assuming it exists.

A small local SQLite database is recommended for assignments, checkpoints, and the submission outbox. Use transactions to prevent a crash from marking work complete without preserving its result. Protect secrets separately in the OS credential store. Provide a user-visible way to inspect and clear local data after ensuring there are no unsent results, with clear confirmation before deleting pending submissions.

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

- **macOS first:** Metal backend where compatible, Keychain storage, signed/notarized app packaging, and system-browser login.
- **Windows:** portable C++ CPU solver first, Windows Credential Manager, and signed installer; add a GPU backend only after an equivalent evaluator implementation and benchmark exist.
- **Linux:** portable C++ CPU solver first, Secret Service/libsecret credential storage where available, and documented headless installation. GPU support can be added through a separately validated backend.

The application coordinator and protocol library should build without the desktop UI framework. Package the GUI and CLI from the same application codebase, but allow the CLI-only build to omit GUI dependencies. A platform/backend is advertised to the server only when it has a registered evaluator identity and passes the same conformance suite.

## Implementation plan

Stages should leave a usable, testable result at each boundary.

### Stage 1 — Native assigned-range solver contract

- [ ] Specify the exact mapping from the server's seven-nibble prefix and lease interval to native candidate IDs.
- [ ] Cover zero/leading-zero prefixes and the final prefix whose exclusive endpoint is `2^64`; do not inherit the standalone CLI's nonzero-leading search-domain shortcut.
- [ ] Add a native range API with deterministic output, winner ties, cancellation/progress boundaries, and versioned checkpoints.
- [ ] Connect the existing C++/Metal implementations through a `SolverBackend` adapter without duplicating machine semantics.
- [ ] Add conformance tests against shared canonical fixtures and the existing server/browser result validator.
- [ ] Benchmark equivalent assigned ranges on macOS and record backend, hardware, evaluator identity, throughput, and completion time.

**Exit criteria:** A native executable can process a server-shaped assignment locally and produce a canonical result accepted by the existing validation contract, with no website credentials involved.

### Stage 2 — Shared client coordinator and CLI

- [ ] Add the portable coordinator, protobuf API client, typed campaign models, and injectable HTTP/clock/storage dependencies.
- [ ] Implement the command interface and headless CLI mode, including status JSON and clean signal handling.
- [ ] Select and implement the coordinator ownership/control model from Q4, with local account/data-store locking.
- [ ] Add local SQLite schema for account-scoped assignments, checkpoints, and durable submission outbox.
- [ ] Implement leasing, compatibility checks, progress events, retries, receipt recording, and restart recovery against fake API services.
- [ ] Keep offline solver commands in `4917-cpp` independent from authenticated worker mode.

**Exit criteria:** A test account and fake coordinator can run the complete lease → solve → submit lifecycle from a terminal, including interruption and retry tests.

### Stage 3 — Website device authorization

- [ ] Design and implement native device-code issuance, user approval, token exchange/rotation, and revocation.
- [ ] Add account settings to list and revoke native devices.
- [ ] Apply account blocked-state, campaign scope, and ownership authorization to native requests.
- [ ] Preserve browser session/origin protections while adding the native-token path, and implement the evaluator identity policy selected in Q3 before native work is leased.
- [ ] Document token scopes, expiration, rotation, rate limits, and failure responses.
- [ ] Add API security tests for expired, revoked, wrong-account, wrong-campaign, and unauthorized submissions.

**Exit criteria:** CLI authorization works without browser-cookie access, and revoked/expired credentials cannot lease or submit.

### Stage 4 — macOS desktop shell

- [ ] Build the desktop UI over the same coordinator and command/status interface as the CLI.
- [ ] Add sign-in, campaign selection, active range, solver backend, progress estimate, pause/resume/stop, and receipt states.
- [ ] Add Keychain credential storage and macOS application packaging/signing instructions.
- [ ] Add reduced-resource and battery-aware run controls.
- [ ] Verify navigation, sleep/wake, network loss, restart, logout, and account switching.

**Exit criteria:** A volunteer can install the macOS app, authorize it, process and submit a range, and see the server receipt without using a terminal.

### Stage 5 — Release hardening and additional platforms

- [ ] Add Windows and Linux credential-store adapters and package CLI-only builds first, following the credential policy selected in Q6.
- [ ] Add a platform solver backend only after semantic conformance and representative-range benchmarks pass.
- [ ] Publish install/update/uninstall instructions, privacy behavior, log collection, and supported platform matrix.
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
- Test concurrent GUI/CLI startup, coordinator/data-store locking, authorized local control, and credential-store-unavailable behavior.
- Test desktop account switching, system-browser return, sleep/wake, app restart, and pending receipt display.
- Keep GUI tests focused on critical user flows; keep lease, solver, and retry logic in deterministic coordinator tests.

### Performance

- Benchmark a representative full assigned range, not an unrelated short prefix or kernel-only loop.
- Record solver-only throughput separately from end-to-end time including startup, checkpointing, API progress, and submission.
- Compare macOS Metal and portable CPU against browser WebGPU/WASM on the same machine and exact assignment fixtures.
- Report warm-up, range size, evaluator build, GPU/CPU model, OS version, and variance. Do not use benchmark speed alone to choose a backend if results are not semantically equivalent.

The first usable release is accepted when a user can authorize the native client, receive a valid assignment, see which native backend is processing it, observe progress, restart safely during work, and receive a server-side receipt for a complete canonical result. The CLI must complete the same flow without a graphical session after authorization.
