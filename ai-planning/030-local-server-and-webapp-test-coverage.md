# 030: Local server and web app test coverage

Created: 2026-12-08

## Purpose

Add durable regression coverage for the local Proposal 18 service and its React
web app, focusing on the boundaries where browser, HTTP API, account identity,
range allocation, and durable receipts meet. The goal is to make the normal
verification commands catch failures that currently appear only after a user
starts a run or signs in through a development link.

This proposal defines test work; it does not change runtime behavior or expand
the production feature scope.

## Current coverage

The local service already has focused tests for SQLite account and guest
ownership, leases, receipts, replay ingestion, backups, object storage, runtime
startup, and Hono routes. The browser has controller tests, mocked Playwright
flows for campaign setup, and one local-service Playwright flow that signs in
with a magic link and completes work. Those suites provide useful foundations,
but important cross-layer behavior is unevenly represented.

Verification after merging `codex/candidate-range-explanation` exposed concrete
gaps. The local suite ran 82 tests: 24 passed and 58 failed. Of the failures,
56 share a fixture/setup error caused by the now-enforced full-range contract;
they fail before reaching the individual behavior they intend to exercise.

- Server fixtures still use clipped or small length-16 ranges even though the
  current campaign contract requires each client to request one complete
  nine-nibble suffix range. The failures say
  `clients must request exactly one full length-16 candidate range` or
  `maxCandidatesPerUnit must equal one full length-16 candidate range`.
- The local OAuth route test expects a redirect but gets a 503
  `account sign-in is temporarily unavailable`; its fixture does not establish
  the complete provider/session setup required by the route.
- The runtime test expects the primary campaign in the evaluator manifest, but
  the service test command does not run `build:manifest` before the runtime
  tests consume the generated manifest.
- A fresh worktree also needs `npm run build:wasm` before `npm test`; without
  that generated prerequisite, the UI build fails before any local tests run.
- Browser controller tests pass (30/30). Mocked Playwright tests pass 19/20;
  `device-speed.spec.js` expects “Recommended default: Automatic”, but that
  text is not rendered after its speed test. The mocked flows still do not
  prove same-browser guest linking or all allocation/receipt failure states.

The implementation should first align these existing tests and their fixtures
with the active contracts, then add the missing boundary tests below. A test
must not be weakened merely to make the suite green: assertions should check
the contract currently documented in `web/local/README.md` and the relevant
accepted proposals.

## Test design principles

- Keep mathematical evaluator correctness in the native/WASM evaluator suites;
  test the service's allocation, ownership, receipt, and presentation contracts
  at their own boundaries.
- Use temporary SQLite databases and object directories for server tests.
  Avoid depending on a developer's `web/local/data` database.
- Use injected clocks, deterministic IDs, fake worker implementations, and
  controllable HTTP responses instead of sleeps or real OAuth providers.
- Exercise the Hono app through its public `fetch` interface for route behavior;
  reserve port-binding tests for runtime startup and shutdown.
- Keep ordinary browser CI independent of GPU availability, external email,
  ngrok, provider credentials, and production services.
- Keep one small real local-server browser journey as a separate integration
  tier. It should exercise the built React app and real local API with seeded
  test identities and no inbox access.

## Local server coverage

### 1. Campaign allocator and generalizer

Add deterministic tests around the length-16 campaign's seven-nibble server
prefix and nine-nibble client suffix:

- A valid lease always represents exactly `16^9` candidate IDs with a
  half-open interval `[start, end)`; the final interval ends at the exact
  exclusive endpoint `2^64` without converting it to an unsafe JavaScript
  number.
- A request smaller or larger than the campaign's complete range is rejected
  with a stable client error and does not advance allocation state.
- Repeating the same request ID returns the same assignment. Different
  clients receive non-overlapping intervals, and all intervals together cover
  the expected space without gaps or duplication.
- The checked suffix generalizer skips only ranges whose representative proof
  establishes the same outcome. Boundary fixtures cover each leading-nibble
  family, the first range, transitions between proof families, and the final
  suffix range.
- A useful lease is produced promptly for a fresh campaign. The regression
  assertion should bound the number of certification records/operations, so a
  change cannot accidentally expand millions of tiny ranges before returning
  the first lease.
- Unsupported representatives remain eligible for ordinary client work.
  For proven ranges, tests assert both exact skipped bounds and the recorded
  proof identity/version.
- Concurrent allocator calls through separate SQLite connections yield one
  consistent disjoint allocation history. A failure during certification or
  persistence rolls back certificates, cursor movement, and lease issuance as
  one transaction.

These are service and allocator tests, not a second copy of the machine
semantics. Use hand-constructed proof fixtures and a small number of
canonical-evaluator integration cases to verify the connection to the
generalizer.

### 2. Run lifecycle, leases, and receipts

Extend the existing port-contract and local-service tests for:

- create is inert; start makes work available; pause blocks new leases but
  retains outstanding leases; resume allows them to continue; stop and expiry
  prevent new leases and return unfinished work according to the documented
  policy;
- an allowance counts complete candidate ranges, not individual candidate
  IDs, and run completion happens only after every allowed range is received;
- lease retry identity, renewal, expiry, reassignment generation, stale
  worker rejection, and duplicate receipt submission remain idempotent across
  database reopen;
- malformed candidate bounds, evaluator versions, digest/length mismatches,
  missing manifests, and invalid receipt schemas do not mutate durable
  accounting;
- receipt acknowledgement is returned only after its durable receipt/outbox
  transaction commits; a retry after an ambiguous response returns the same
  result;
- rejected or pending replay never appears as an accepted winner, and account
  contribution summaries distinguish pending, accepted, and rejected work.

### 3. Identity, authorization, and origin boundaries

Exercise route behavior for guest and account sessions, not only store-level
methods:

- missing, malformed, expired, and foreign guest/account cookies cannot read
  or mutate another principal's runs, leases, receipts, or history;
- linking an existing guest to a signed-in account is idempotent and preserves
  run ownership; a guest linked to a different account is rejected without
  partial mutation;
- a magic link issued for a seeded local test account can be consumed once,
  on the same origin, in the browser that owns the guest session; it creates an
  authenticated account session and links that guest;
- expired, reused, tampered, cross-origin, or unknown-user development links
  fail without authenticating or linking another guest;
- development magic-link routes are available only under the local profile,
  only for explicitly seeded test identities, and are absent when the feature
  flag is off;
- production-style profiles never expose the development-link shortcut;
- logout clears the account session and updates `GET /api/account/session`;
  it does not erase unrelated guest state or stop a run that is designed to
  continue locally;
- forwarded host/protocol values are trusted only under the local proxy
  policy. Login links use the request's public origin, while untrusted
  forwarded headers cannot redirect links or weaken same-origin checks;
- provider-start and callback routes cover disabled providers, invalid state,
  wrong provider/origin/guest binding, replayed callbacks, and successful
  callback cookie attributes without relying on live Google/GitHub credentials.

Where provider-library behavior itself is already covered upstream, keep these
tests focused on the app's state binding and route composition.

### 4. Hono routing and runtime composition

Add route-level regression cases for:

- API errors use the expected JSON schema and status; malformed JSON, oversized
  bodies, unsupported methods, and unknown API paths do not return an HTML
  application shell;
- known React deep links serve the app shell, while unknown paths remain
  unavailable;
- `Set-Cookie` flags, cache headers, and content types are correct for guest
  creation, sign-in, logout, and public snapshots;
- the runtime builds its evaluator manifest as part of the documented test or
  fixture setup, then validates campaign identity, artifact digests, and
  required primary campaign metadata;
- startup fails before binding when required artifacts or writable storage are
  missing, and ordered shutdown closes HTTP/replay/SQLite resources without
  losing committed WAL data.

Make the normal `web/local` verification command self-contained: it should
either build the manifest before runtime tests or provide an explicit isolated
manifest fixture. It must not pass only because a generated file happens to
exist in a developer's ignored build directory.

## Web app coverage

### 1. Controller and component tests

Add deterministic controller tests for the live run and account flows:

- starting a run navigates to `/live-run` only after the server confirms
  creation; creation, start, or navigation-precondition failures remain
  visible and retryable;
- lease polling distinguishes no work available, network failure, expired
  session, forbidden ownership, and exhausted campaign; transient errors can
  retry without duplicating a request or losing the run ID;
- pause, resume, stop, and page navigation preserve controller state and do
  not silently report success when the server rejects the action;
- completion counters update only after the local evaluator finishes and the
  server durably acknowledges the receipt; pending validation is labelled as
  pending rather than as a winner;
- logout clears the displayed account identity and refreshes route state even
  when an error occurs; successful logout is reflected immediately without a
  full-page reload;
- development link UI handles an unavailable endpoint, invalid link, expired
  link, and successful sign-in while preserving the guest session in that
  browser;
- accessible status/error text is associated with the affected controls, and
  buttons are disabled only while their own operation is pending.

### 2. Mocked Playwright user journeys

Extend `web/browser/app/e2e/` with browser-visible checks for:

- guest campaign flow: campaign → run setup → create/start → live run, with
  navigation only after server success;
- create/start failure: the user stays on an actionable page, sees the server
  error, and can retry;
- lease request failure followed by successful retry; ensure there is one
  active request at a time and no false progress counters;
- a completed local unit whose receipt is acknowledged, and a completed local
  unit whose receipt remains pending validation;
- pause/resume/stop controls and status transitions, including API rejection;
- sign in, account identity display, logout, and UI state refresh;
- narrow mobile viewport behavior for the live run page, status panel, and
  error/retry controls.

Keep these service calls mocked and deterministic. They should test rendering,
navigation, and user feedback rather than duplicate server authorization logic.

### 3. Real local-server Playwright journey

Keep `test:e2e:local` as the focused cross-layer suite, with isolated fixture
database and object paths per run. Cover at minimum:

1. Seed or provision the documented local test identity.
2. Create a guest session in the browser.
3. Request the no-email development magic link through the visible login UI.
4. Open the returned link in the same browser context and assert the account is
   signed in and the guest session is linked.
5. Configure one complete candidate range and start the run.
6. Observe a lease, local candidate processing, and a durable receipt.
7. Wait for the expected final receipt/validation state with bounded polling;
   fail with a diagnostic snapshot on timeout.
8. Reload or navigate away and back, then confirm server-backed counters and
   account identity remain coherent.
9. Sign out and verify the UI and API session both reflect signed-out state.

The test must not use email access, ngrok, the developer's persistent database,
or a production provider. It should clean only its own temporary fixture
directory after all processes have closed it.

## Test commands and reporting

Keep separate commands for fast feedback and slower integration coverage:

- `npm --prefix web/local test`: local adapter, route, runtime, persistence,
  and native replay integration tests; deterministic and suitable for CI.
- `npm --prefix web/browser run test:controllers`: browser controller unit
  tests, including new run/session transitions.
- `npm --prefix web/browser run test:app`: mocked Playwright user journeys,
  independent of local server state and GPU.
- `npm --prefix web/browser run test:e2e:local`: real local-server browser
  journey with an isolated fixture database and bounded runtime.

Failure output should include the run ID, lease request ID, HTTP status/error
code, current counters, and last UI status where safe. It must omit magic-link
tokens, cookies, OAuth tokens, and personal credentials.

## Delivery sequence

1. Fix the current verification blockers: update full-range lease fixtures,
   make the OAuth route fixture configure its expected provider/session state,
   and make runtime manifest setup explicit and reproducible.
2. Add allocator/generalizer boundary and transaction rollback tests, including
   a fast first-lease regression case.
3. Add server route coverage for account/guest linking, local development links,
   origin policy, logout, and API error boundaries.
4. Add controller tests and mocked Playwright coverage for run lifecycle,
   errors, retry, receipts, and auth UI state.
5. Harden and extend the real local-server Playwright journey with isolated
   state and same-browser account linking.
6. Document the test tiers and make CI run the fast deterministic suites on
   each change, with the real-server journey in a dedicated integration job.

## Acceptance criteria

- The current `web/local` verification command passes from a clean checkout
  without relying on ignored generated manifests or a developer database.
- Length-16 allocator tests prove complete nine-nibble lease boundaries,
  exact `2^64` endpoint handling, disjoint allocation, idempotent retries, and
  bounded certificate generation.
- Server tests prove guest/account ownership and local development magic-link
  boundaries, including same-browser guest linking and disabled behavior
  outside the local profile.
- Browser tests prove run navigation occurs only after successful creation and
  that allocation, receipt, auth, and lifecycle failures are visible and
  retryable without inventing progress.
- The real local-server browser journey completes one deterministic range and
  verifies the durable receipt and sign-out state without external services.
- Test diagnostics help distinguish client, Hono route, SQLite transaction,
  and browser-controller failures without exposing secrets.

## Out of scope

- Replacing the current test frameworks or introducing a new coverage vendor.
- GPU-dependent tests in the default CI path.
- Load testing the full `2^64` candidate space.
- Live Google/GitHub OAuth, real email delivery, ngrok, or production AWS
  account testing.
- Implementing RBAC/trusted contributor behavior from proposal 026; this
  proposal tests existing identity and participation behavior only.
