# Local Proposal 18 runtime

## Directory layout

- `src/server/` contains the HTTP API, local service, runtime composition, and start entrypoint.
- `src/auth/`, `src/stores/`, and `src/replay/` contain the local persistence and execution adapters.
- `src/backup/`, `src/dev/`, and `src/artifacts/` contain operator commands, development account helpers, and artifact-manifest generation.
- `test/` groups tests by server, auth, stores, replay, and backup responsibility.

Use the package scripts from the repository root; for example, `bun run --cwd web/local start`.

The replay supervisor uses the canonical Emscripten WASM evaluator for winner validation and SQLite execution leases with per-claim tokens and generations. It advances one bounded instruction slice per claim and stores resumable checkpoints in the immutable object store. Only expired claims are recovered, in bounded pages. Evaluator or checkpoint failures are deferred with the last trusted checkpoint intact; these conditions do not reject a claimed mathematical result.

The 32 MiB cap bounds checkpoint input/output. It does **not** cap the evaluator's live visited-state memory or other process overhead. Large replay states may therefore still consume substantial memory before serialization fails.

Each WASM replay gets a validated positive uint32 instruction budget (100,000 by default). Healthy continuation slices do not increase infrastructure retry backoff.

Replay checkpoints are moving to immutable SHA-256 object references. The local object store fsyncs a temporary file before no-replace publication and verifies both length and digest on reads. SQLite records the reference only after the object is durable and the current replay lease/revision still matches; legacy checkpoint BLOBs remain authoritative until that fenced update succeeds. A crash or stale lease can leave an unreferenced immutable object. This slice intentionally adds no garbage collector.

## Starting the local runtime

Requirements: Node.js 22 or newer, Bun (package manager), CMake, and an installed Emscripten SDK
(`emcmake` must be on `PATH`). From the repository root, install local runtime
dependencies, build the runtime artifacts, and start the server:

```sh
bun install --cwd web/local --frozen-lockfile
bun install --cwd web/browser --frozen-lockfile
bun run --cwd web/local build:runtime
bun run --cwd web/local start
```

Open <http://127.0.0.1:8000>. The default build provisions only the
`longest-program-search-v1` campaign at length 16. The server leases complete
ranges, each covering one fixed seven-nibble prefix and all `16^9` suffix
candidates. Every client must finish the full range; run allowances are whole
numbers of ranges and can never clip a lease. The browser divides each
complete range among local workers. If a client pauses, stops, or loses its
lease before completion, the range remains uncredited and can be reassigned.
Before dispatch, the local server applies the currently checked
entry-HALT and silent-opcode/HALT suffix rules; unsupported representatives
are sent to clients normally.

`bun run start` runs only the already-built runtime. `bun run build:runtime` builds
the native compatibility worker, browser and Node-compatible WASM, and React
client bundle, then writes the evaluator manifest. Winner replay uses the WASM
artifact whose module and binary hashes are recorded in that manifest.
That manifest records campaign/evaluator identity and the byte length and
SHA-256 digest of the native compatibility worker and the browser and Node WASM
modules and binaries; startup rejects missing or mismatched artifacts.

The runtime resolves and reports the SQLite database, immutable object
directory, browser asset directory, native worker, and evaluator manifest.
Defaults are under `web/local/data`, `web/browser/dist`, and `build/native-proposal18`;
`P18_DATABASE_PATH`, `P18_OBJECT_DIRECTORY`, `P18_STATIC_DIRECTORY`,
`P18_REPLAY_EXECUTABLE`, and `P18_EVALUATOR_MANIFEST` override those paths.
Preflight checks assets, executable permissions, manifest digests, and
persistence writeability before binding `127.0.0.1`. HTTP starts before replay
scheduling. SIGINT/SIGTERM use ordered, bounded shutdown; a shutdown deadline
failure exits nonzero while retaining database and object data.

## Email accounts in local development

The local profile stores Better Auth records in the same SQLite database as
the runtime. Magic-link messages go to Mailpit; the
development SMTP endpoint is `127.0.0.1:1025` and its inbox is
<http://127.0.0.1:8025>. Start Mailpit with `bun run --cwd web/local mailpit`.
When using Vite (`bun run --cwd web/browser dev:app`), `/api` requests proxy
to the local API at port 8000.
Email magic-link routes are disabled by default. Enable them for local development
with `P18_EMAIL_AUTH_ENABLED=true bun run --cwd web/local start`. The local start
script selects the local profile automatically.

To provision the predictable, verified fixtures, run:

```sh
bun run --cwd web/local auth:seed-dev-users
```

The command provisions and verifies the local-only identities
`new-volunteer@example.test`, `returning-volunteer@example.test`,
`trusted-volunteer@example.test`, and `admin@example.test` through Better Auth's
magic-link flow, and creates stable application account mappings. The trusted
volunteer has the regular user role and trusted contributor status; the
development administrator is a separate account. It can be rerun safely. The
app stores no password hashes for these users.

To print a five-minute sign-in link for an existing verified fixture, run:

```sh
bun run --cwd web/local auth:magic-link -- --email new-volunteer@example.test
```

The helper is restricted to the local profile and database. Its output is a
bearer link; open it in the browser using the same origin configured for the
runtime. On the login page, the **Get a development link (no email)** button
generates and displays a link directly for any seeded fixture, without
Mailpit or inbox access. Open it in that browser to sign in; user-specific work requires the authenticated account. This button and endpoint are available only in the local
profile and only for the seeded test accounts; set
`P18_DEV_MAGIC_LINKS_ENABLED=false` to turn them off. Anyone with access to your
development tunnel can sign in as these test users, so do not use real accounts
or real data in the local database.

The runtime currently serves the local demo campaign and local browser client.
It does not provide a production deployment profile or a guarantee that
worst-case replay memory fits within 512 MiB.

## Inspecting the React views

Install the browser workspace dependencies with `bun install --cwd web/browser --frozen-lockfile`,
then run `bun run --cwd web/browser storybook`. Open
<http://localhost:6006> to inspect the account, capability check, run,
setup, history, and leaderboard stories. Stories use sample presentation data
and do not start workers or contact the local service. Build the static Storybook
with `bun run --cwd web/browser build:storybook`.

The browser Playwright smoke tests can run without native or WASM builds:

```sh
bun run --cwd web/browser test:app
```

They build the React bundle, launch a static preview server, mock service
responses, and verify campaign loading, leaderboard rendering, signed-in account access,
and that compute remains idle until explicitly started.

## Optional account sign-in

Google and GitHub sign-in are optional. Set `GOOGLE_CLIENT_ID` together with
`GOOGLE_CLIENT_SECRET`, and/or `GITHUB_CLIENT_ID` with `GITHUB_CLIENT_SECRET`,
before starting the runtime. An incomplete pair disables only that provider;
user-specific APIs require authentication; provider sign-in remains unavailable until configured. Register
the exact callback URI for the local origin and port, for example
`http://127.0.0.1:8000/api/account/callback/google` or
`http://127.0.0.1:8000/api/account/callback/github`.

The browser starts login with a same-origin empty form POST to
`/api/account/{google|github}/start` and logs out with
`POST /api/v1/account/logout`. The provider callback is a GET.
Successful login sets the opaque `p18_account` HttpOnly cookie. OAuth state, origin validation, PKCE, nonce, expiry, and replay protection are independent of browser identity. `GET /api/v1/account/session` returns an
`AccountSessionResponse` Protobuf message (200 or 401).
Provider access tokens and email/profile claims are not retained. Better Auth's
own `/api/auth/*` endpoints remain a named protocol exception: their sign-in
and sign-out handlers require Better Auth's JSON/form protocol. The app-owned
session and development-link APIs use Protobuf; provider-start and callback
routes retain ordinary HTTP forms and redirects.

## Local backup and restore

Back up the SQLite database and every referenced immutable replay checkpoint
with `bun run backup -- <database.sqlite> <object-directory> <new-backup-dir>`.
Verify it with `bun run backup:verify -- <backup-dir>`, and restore it into a
new directory with `bun run backup:restore -- <backup-dir> <new-restore-dir>`.
The restore result places `database.sqlite` and `objects/` in that directory.
Both destination directories must be new. Backup publication writes and syncs
the manifest last, then atomically publishes the completed directory. Restore
verifies the backup first, copies into a staging directory, rechecks SQLite and
checkpoint objects, and publishes only after those checks pass.

The format contains `manifest.json`, `database.sqlite`, `objects.ndjson`, and
only the referenced files under `objects/<digest-prefix>/<sha256>`. Database
creation uses SQLite's backup API, so committed WAL state is included. Checks
run read-only without constructing `LocalDomainService` or invoking its
migrations. Legacy checkpoint BLOBs stay in the SQLite snapshot. The manifest
records format/schema versions, evaluator identities, sizes and SHA-256 hashes;
runtime binaries, browser assets, and secrets are excluded.

This is a local durability and operations slice. It is not a canonical AWS
migration, epoch fencing, retention policy, or proof that replay fits within a
512 MiB host limit. Keep the database and object directory from the same
runtime state when creating a backup.
# Optional account persistence boundary

`SqliteAccountStore` shares the campaign database and stores provider identities, canonical accounts, and opaque account-session hashes. Runs and contribution records use account IDs directly. Startup deletes legacy guest-owned work and guest contribution data without migration, removes guest schema and membership links, and preserves Better Auth users/sessions plus independent OAuth login-attempt state. Provider OAuth callbacks and UI remain a separate slice; this store does not match email addresses or usernames.

### Protobuf API generation

The versioned application data API uses binary Protocol Buffers at `/api/v1/`.
Install the standard Protocol Buffers compiler (`protoc` 36.2) and the package
dependencies (with Bun) used by the shared package and local/browser apps:

```sh
bun install --cwd shared --frozen-lockfile
bun install --cwd web/local --frozen-lockfile
bun install --cwd web/browser --frozen-lockfile
```

Then generate the browser and server message classes with:

```sh
bun run --cwd shared generate
```

The generator checks the `protoc` version before writing output. It writes
ignored files under `shared/generated/proto/`; rerun it after a clean clone,
and before running individual Node test commands that import Protobuf classes.
The normal `shared` and `web/local` `bun run test` commands, local service start, and
browser UI build generate classes automatically. The `.proto` files under
`shared/proto/` are authoritative. Generation uses the official `protoc-gen-js`
JavaScript plugin and the `google-protobuf` runtime; generated files are build
artifacts and must not be committed or edited by hand. The API uses
`application/protobuf` for these binary messages. Unsigned 64-bit values use
decimal-string JS bindings (`jstype = JS_STRING`) to avoid precision loss in
JavaScript.
