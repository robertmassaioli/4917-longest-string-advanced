# Local Proposal 18 runtime

The native replay supervisor uses SQLite execution leases with per-claim tokens and generations. Only expired claims are recovered, in bounded pages. A worker timeout, malformed frame, or checkpoint that exceeds the 32 MiB transport/persistence cap is deferred with its last trusted checkpoint intact; these conditions do not reject a claimed mathematical result.

The 32 MiB cap bounds checkpoint input/output and the supervisor's retained frame buffer. It does **not** cap the evaluator's live visited-state memory or other process overhead. Large replay states may therefore still consume substantial memory before serialization fails. This implementation makes no claim that native replay is safe within a 512 MiB host limit.

Each subprocess gets a validated positive uint32 instruction budget (100,000 by default), a wall-clock deadline, and SIGTERM followed by SIGKILL escalation. Healthy continuation slices do not increase infrastructure retry backoff.

Replay checkpoints are moving to immutable SHA-256 object references. The local object store fsyncs a temporary file before no-replace publication and verifies both length and digest on reads. SQLite records the reference only after the object is durable and the current replay lease/revision still matches; legacy checkpoint BLOBs remain authoritative until that fenced update succeeds. A crash or stale lease can leave an unreferenced immutable object. This slice intentionally adds no garbage collector.
