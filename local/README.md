# Local Proposal 18 runtime

The native replay supervisor uses SQLite execution leases with per-claim tokens and generations. Only expired claims are recovered, in bounded pages. A worker timeout, malformed frame, or checkpoint that exceeds the 32 MiB transport/persistence cap is deferred with its last trusted checkpoint intact; these conditions do not reject a claimed mathematical result.

The 32 MiB cap bounds checkpoint input/output and the supervisor's retained frame buffer. It does **not** cap the evaluator's live visited-state memory or other process overhead. Large replay states may therefore still consume substantial memory before serialization fails. This implementation makes no claim that native replay is safe within a 512 MiB host limit.

Each subprocess gets a validated positive uint32 instruction budget (100,000 by default), a wall-clock deadline, and SIGTERM followed by SIGKILL escalation. Healthy continuation slices do not increase infrastructure retry backoff.

Replay checkpoints are moving to immutable SHA-256 object references. The local object store fsyncs a temporary file before no-replace publication and verifies both length and digest on reads. SQLite records the reference only after the object is durable and the current replay lease/revision still matches; legacy checkpoint BLOBs remain authoritative until that fenced update succeeds. A crash or stale lease can leave an unreferenced immutable object. This slice intentionally adds no garbage collector.

## Starting the local runtime

`npm start` runs only the already-built runtime. It does not invoke CMake or
download dependencies. Build the native replay worker and browser WASM, then
write the evaluator manifest explicitly with `npm run build:runtime` (which
requires CMake and Emscripten). The manifest records campaign/evaluator identity
and the byte length and SHA-256 digest of the native worker and both WASM files;
startup rejects missing or mismatched artifacts.

The runtime resolves and reports the SQLite database, immutable object
directory, browser asset directory, native worker, and evaluator manifest.
Defaults are under `local/data`, `web/browser`, and `build/native-proposal18`;
`P18_DATABASE_PATH`, `P18_OBJECT_DIRECTORY`, `P18_STATIC_DIRECTORY`,
`P18_REPLAY_EXECUTABLE`, and `P18_EVALUATOR_MANIFEST` override those paths.
Preflight checks assets, executable permissions, manifest digests, and
persistence writeability before binding `127.0.0.1`. HTTP starts before replay
scheduling. SIGINT/SIGTERM use ordered, bounded shutdown; a shutdown deadline
failure exits nonzero while retaining database and object data.

The runtime currently serves the local demo campaign and local browser client.
It does not provide a production deployment profile or a guarantee that
worst-case replay memory fits within 512 MiB.

## Local backup and restore

Back up the SQLite database and every referenced immutable replay checkpoint
with `npm run backup -- <database.sqlite> <object-directory> <new-backup-dir>`.
Verify it with `npm run backup:verify -- <backup-dir>`, and restore it into a
new directory with `npm run backup:restore -- <backup-dir> <new-restore-dir>`.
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
