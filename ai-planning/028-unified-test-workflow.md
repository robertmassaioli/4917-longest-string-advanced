# Proposal 028: Unified test workflow

Created: 2026-12-08

## Purpose

Make the repository's browser tests discoverable and runnable from one
Playwright Test UI, with clear suites for the React app, the local service, and
optional live-service and WebGPU coverage. Provide one predictable command for
the complete automated test workflow while keeping each test at the runner and
environment that fit it.

Today, `web/browser` has several Playwright configurations and overlapping
scripts. The Playwright UI can open successfully while showing no tests if it
was started against a different configuration from the suite the developer
expected. The local service also has useful `node:test` suites which cannot be
discovered in Playwright UI. This proposal gives those tests a clear place
without converting them to a less suitable runner just to make one UI display
everything.

## Current test groups

| Group | Current location and runner | Environment |
| --- | --- | --- |
| React app browser flows | `web/browser/app/e2e`, `app/playwright.config.js` | Builds the UI and runs Vite preview on port 4173; most flows mock API responses |
| Local-service browser flows | `web/browser/e2e`, `playwright.config.js` | Starts an isolated local service and SQLite database on port 8000 |
| WebGPU browser flows | Tagged tests in `web/browser/e2e`, `playwright.gpu.config.js` | Chromium with WebGPU launch flags and the local service |
| Live local-service journey | `web/browser/app/e2e-local`, `app/playwright.local.config.js` | Uses a separately running service and seeded development accounts; requires a configured origin |
| Local service and evaluator unit/integration tests | `web/local/test` and related files, `node:test` | Temporary databases, fakes, and local fixtures |
| Browser controller and helper tests | `web/browser`, `node:test` | In-process; no browser required |

The exact case counts are expected to change. The architectural distinction is
that Playwright browser tests can share a test browser UI, while Node's built-in
test runner remains the right home for fast service, evaluator, and controller
tests.

## Proposal

### 1. Establish one canonical Playwright configuration

Create a central Playwright configuration in `web/browser` with named projects
for each browser-test group:

- **App flows**: the current `app/e2e` tests against the built UI preview.
- **Local service flows**: the current `e2e` suite against an isolated local
  service and database.
- **WebGPU**: the `@webgpu` cases, with the required browser flags and a longer
  timeout. Keep this project opt-in for ordinary runs because it depends on
  machine/browser GPU support.
- **Seeded local journey**: the `e2e-local` suite, included only when its
  required local origin is configured. It must continue to state clearly that
  the user accounts need to be seeded; it must never silently point at a
  production service.

Playwright supports multiple `webServer` entries in one configuration, so the
app preview and isolated local service can be started together when the
selected projects need them. Keep their ports and readiness URLs explicit.
Give each project its own `testDir`, `testMatch`/`grep`, base URL, timeouts, and
browser settings so a test appears in only its intended project. The project
names should be visible in the Playwright UI and in command-line reports.

The seeded journey should be conditionally added only when its origin is
provided. The configuration should fail with an actionable message if a user
explicitly selects that suite without its required origin. Do not launch a
public tunnel or use a developer's database as an implicit test prerequisite.

### 2. Keep unit and service tests in their existing runners

Retain `node:test` for `web/local` service/evaluator tests and in-process
browser-controller tests. Add a clearly named full-check command that runs
these Node suites and then the ordinary Playwright projects. This gives the
repository one command for broad verification without forcing unit tests into
a browser or making every UI test pay the service-test setup cost.

The Playwright UI is the single place to browse and run all browser cases. The
Node test output remains available from the command line and any Node test UI
that is adopted separately; these cases will not appear in Playwright's test
tree.

### 3. Make commands explicit and consistent

Replace ambiguous aliases and duplicate defaults with a small command matrix.
For example:

```text
npm run test:unit             # Node test suites for browser helpers/controllers
npm run test:service          # web/local node:test suites
npm run test:browser          # all ordinary, non-GPU Playwright projects
npm run test:browser:app      # only app-flow project
npm run test:browser:service  # only local-service browser project
npm run test:browser:gpu      # only WebGPU project
npm run test:browser:live     # seeded journey, requires configured local origin
npm run test:all              # unit + service + ordinary browser tests
npm run playwright:ui:desktop # unified Playwright UI as a desktop window
npm run playwright:ui:browser # unified Playwright UI at a printed local URL
```

These are proposed names; implementation should align with existing package
script conventions and put service commands in the package that owns them.
There should be no generic `test:ui` or `test:e2e:ui` alias that opens a
different configuration from the explicit UI scripts. A developer choosing
desktop or browser mode should see the same project list and test discovery.

### 4. Share configuration and test utilities

Move repeated Playwright defaults (reporter, trace policy, browser selection,
timeouts, artifact paths) into small shared config helpers. Keep server
commands and environment setup close to the project that needs them. Share
fixtures for seeded identities, deterministic local API setup, and common
navigation only where the behavior is truly the same; mocked app tests should
not inherit real-service setup just for convenience.

Use unique temporary SQLite paths per Playwright invocation and clean them up
through normal server/test teardown. Keep test server ports configurable, with
the current next-available-port behavior for the browser UI launcher.

### 5. Migrate in stages

1. **Complete** — Add the central configuration and projects without deleting the existing
   configurations. Confirm every current Playwright test is discovered once
   under the intended project.
2. **Complete** — Route `test:app`, `test:e2e`, `test:gpu`, and local-journey commands through
   the central configuration and compare case lists and results.
3. **Complete** — Point both explicit Playwright UI launchers at the central configuration;
   verify that app and local-service tests appear by project and can be run
   individually. Unified discovery was verified with 55 tests across the
   `app` and `service` projects.
4. **Complete** — Add the `test:all` orchestration command and document which commands need
   GPU support, seeded users, or a running local origin.
5. **Pending validation** — Remove the old configuration files only after all
   suites have parity and the new commands have been used successfully in CI
   and local development. The unified config lists 55 ordinary app/service
   tests, but the first `npm run test:all` run failed in the local service
   suite before reaching the browser suites. The browser test workflow is not
   configured in CI yet, so this cleanup gate is not met and the legacy config
   files are being retained for now.

## Isolation and safety rules

- Ordinary checks must run without ngrok, inbox access, OAuth credentials, or
  GPU support.
- Live-service tests are opt-in, require an explicit local origin, and use
  development-only seeded accounts. They must not run against production.
- Every service-backed test run uses its own temporary database and cannot
  write to the developer's persistent local database.
- WebGPU tests stay separate from the default browser run so unsupported
  hardware does not make routine checks flaky.
- No suite is omitted from reports because it uses a different config; all
  browser suites must be selectable from the unified Playwright configuration.

## Acceptance criteria

- One canonical Playwright UI lists app, local-service, and WebGPU projects;
  the live journey appears when explicitly configured.
- Both desktop and browser UI launchers show the same tests and project names.
- Each existing Playwright test is discovered exactly once by the canonical
  configuration and executes under its intended browser/server environment.
- The normal `test:browser` command excludes GPU and live-service cases, and
  the full `test:all` command runs Node unit/service coverage plus ordinary
  browser coverage.
- A developer can run a single named project from the CLI or Playwright UI.
- Starting the UI never silently targets an empty or unrelated config; its
  startup output names the configuration and projects it loaded.
- The live journey gives a clear setup error when its required origin or
  seeded accounts are unavailable, and it does not require email access.
- CI can run the ordinary workflow from a clean checkout without external
  services, persistent local data, or GPU hardware.

## Open implementation decisions

1. Should the live-service project be conditionally included in the central
   config, or remain a separate config while the everyday browser suites are
   unified? Conditional inclusion best matches the one-UI goal, provided its
   explicit environment gate prevents accidental execution.
2. Should `test:all` include the longer seeded local journey? Recommended: no.
   Keep it as an explicit opt-in browser command, while CI runs it in a
   dedicated local-service job with seeded test data.
3. Should WebGPU be visible in the default UI but skipped unless selected, or
   be added only when an environment flag is set? Recommended: keep it
   selectable in the UI with a clear project name, but exclude it from the
   default CLI run.
