# Proposal 019 SQLite storage growth audit

**Date:** 2026-12-06  
**Reviewed implementation:** `1327be6`, with contribution runtime wiring checked at `e016430`

**Scope:** Local SQLite runtime, account and contribution stores, replay checkpoint files, and backup behavior. This is a source review; no storage benchmark or live database measurement was performed.

## Finding

The implementation does not currently bound long-term SQLite size. Completed results and operational records accumulate. Replay checkpoint files create a separate disk risk: superseded and orphaned immutable objects have no garbage collector.

The code bounds individual requests, outstanding leases, replay slices, and snapshot refresh work. Those limits do not bound cumulative history, bytes per day, or total disk use. This is an application retention gap, not evidence that SQLite itself cannot support the design.

## What accumulates

| Stored data | Current lifecycle | Evidence |
|---|---|---|
| Guests and guest session hashes | Created with guest sessions; no expiry field or deletion path | `web/local/src/server/local-service.ts:237,241,530` |
| Runs and lifecycle records | Marked stopped, expired, or completed; rows remain | `web/local/src/server/local-service.ts:246,276,1340` |
| Jobs and lease requests | One job/request per allocation; retained after submission or return | `web/local/src/server/local-service.ts:801,821` |
| Lease renewals | Each distinct successful renewal is retained | `web/local/src/server/local-service.ts:841,886` |
| Submission receipts and canonical result JSON | Full result manifest remains after ingestion and replay | `web/local/src/server/local-service.ts:916,967` |
| Ingestion outbox | Marked dispatched; never deleted | `web/local/src/server/local-service.ts:982,1053` |
| Reported interval summaries | Retained after receipt ingestion | `web/local/src/server/local-service.ts:1028` |
| Replay jobs, claims, outbox records, and witnesses | Terminal rows remain; replay identities are deduplicated | `web/local/src/server/local-service.ts:1035,1046,1049,1288` |
| Account sessions | Expiry/revocation blocks authentication, but rows remain | `web/local/src/auth/account-store.ts:104,114,119` |
| Account memberships/provider identities | Durable rows; no account deletion workflow is present | `web/local/src/auth/account-store.ts:17,38,145` |
| Contribution pending evidence and ledger | Pending row is removed on award; awarded ledger is append-only | `web/local/src/stores/contribution-store.ts:63,97,100,120` |

The initial audit commit did not construct the contribution store. The current runtime now constructs it and refreshes the public projection (`web/local/src/server/runtime.ts:217,258`), but accepted search results are not yet wired to automatically record contribution evidence. The ledger has no cumulative retention policy if/when those writes are connected.

For a successful unit with no winners, the normal path retains at least a job row, lease-request row, receipt with result JSON, dispatched ingestion outbox row, and reported-interval row, plus indexes. Winner reports add replay claims and may add replay jobs, replay outbox records, and witnesses. Idempotency prevents duplicate writes for the same identifiers; it does not cap legitimate unique work.

Expired or stopped leases do not reclaim storage. Returning work retains its old job, inserts a `returned_jobs` row, and queues a ready interval; reallocation creates a new job/request (`web/local/src/server/local-service.ts:1386`). Repeated abandonments therefore grow metadata without advancing campaign coverage. The maintenance supervisor expires runs and recovers interrupted replays, but has no history-retention task (`web/local/src/replay/replay-supervisor.ts:255`).

## Existing cleanup and its limits

- One verified best is upserted per evaluator revision and length (`web/local/src/server/local-service.ts:1292`).
- Replay completion clears the current checkpoint reference/BLOB, but not its immutable object (`web/local/src/server/local-service.ts:1263,1282`).
- The public contribution snapshot is a single row; temporary build rows are deleted after publication or invalidation (`web/local/src/stores/contribution-store.ts:33,209,232`).
- OAuth login attempts are opportunistically cleaned in batches of up to 50 during new attempt creation (`web/local/src/auth/account-store.ts:174`). A burst can remain until subsequent login traffic.
- Repeated identical replay identities share a row (`web/local/src/server/local-service.ts:364`).

None of these mechanisms bounds permanent per-unit history.

## Database, WAL, and object storage are separate risks

The SQLite adapters enable WAL (`web/local/src/server/local-service.ts:225`, `web/local/src/auth/account-store.ts:13`, `web/local/src/stores/contribution-store.ts:10`). The inspected code does not configure a WAL size ceiling, an explicit checkpoint policy, a retention sweep, `auto_vacuum`, or `VACUUM`. Source review cannot establish a hard peak WAL bound. Monitor the WAL separately from the main database; a small pending queue does not imply a small WAL.

The replay supervisor writes every pending replay checkpoint to the immutable object store before committing its fenced database update (`web/local/src/replay/replay-supervisor.ts:215`, `web/local/src/server/local-service.ts:1235`). A stale write may be orphaned; the database replaces the previous reference without deleting the previous object. Terminal completion also clears the reference without deleting that file. `FileObjectStore` deduplicates identical content but offers only `put` and `read` (`web/local/src/stores/file-object-store.ts:22`, `coordinator/core/object-store.ts:8`). The 32 MiB limit is per checkpoint, not a total storage limit. For scale only, 100 unique 1 MiB checkpoints per second would total about 8.24 TiB/day; this is arithmetic, not an observed or expected replay rate.

Backups copy objects referenced by the captured database snapshot (`web/local/src/backup/backup.ts:102`), so a restored destination may omit unreferenced objects. Backups do not clean the live object directory and preserve all retained database history.

## Growth model and illustrative scenarios

Let `J` be allocations (including retries), `S` accepted submissions, `R` distinct successful lease renewals, `W` winner claims, `Q` distinct replay identities, `G/A` guest/account/session records, and `C` contribution events if that store is used. Retained SQLite row volume grows approximately as:

```text
O(J + S + R + W + Q + G + A + C)
```

Actual bytes depend on result-manifest size, ties, indexes, page utilization, and checkpoint data in legacy/direct call paths. A useful measurement formula is:

```text
SQLite bytes/day ≈ accepted units/second × 86,400 × measured retained bytes/unit
```

At an **illustrative, unmeasured** 2 KiB per accepted unit:

| Accepted units/second | Illustrative SQLite growth/day |
|---:|---:|
| 1 | 0.165 GiB |
| 10 | 1.65 GiB |
| 100 | 16.48 GiB |

The default local unit limit is 100 candidates (`web/local/src/server/runtime.ts:244`); candidate-space size is `16^length` (`shared/domain.ts:110-114`). Assuming full raw-domain coverage, no retries, and 100 candidates per unit except the final unit:

| Length | Raw candidate domain | Minimum accepted units |
|---:|---:|---:|
| 8 | 4,294,967,296 | 42,949,673 |
| 9 | 68,719,476,736 | 687,194,768 |

At the same illustrative 2 KiB/unit, this is about **81.92 GiB** for length 8 and **1.28 TiB** for length 9, before retries, extra replay rows, or checkpoint objects. These are bookkeeping scenarios, not predictions of actual run time, feasible throughput, canonical pruning, or measured database size.

## What source review cannot quantify

The source proves the cumulative bound is missing but cannot provide reliable bytes per unit, bytes per day, peak WAL, or checkpoint growth. Those require representative measurements of result/tie manifests, retries and renewals, replay slices and checkpoint sizes, database/WAL/object-directory growth under sustained load, and backup/restore size and duration.

The HTTP body limit is 16 KiB (`web/local/src/server/http-api.ts:186`), and the default outstanding-unit limit is two per run (`web/local/src/server/http-api.ts:190`). These cap individual uploads and concurrent work, not the number of retained uploads over the service lifetime.

## Recommended follow-up

1. Define retention categories and windows for active recovery state, idempotency records, durable campaign evidence, account history, and credit audit records.
2. Add a crash-safe, reference-aware checkpoint collector with a grace period for in-flight writes, stale workers, backups, and restores. Track referenced, unreferenced, and total object bytes.
3. Bound completed operational metadata. Remove dispatched outbox and terminal lease request/renewal rows only after their retry/idempotency windows; retain compact tombstones where needed to reject stale requests.
4. Compact per-unit receipts and result manifests into durable interval/evidence summaries without losing exact coverage, verified winners, credit accounting, or retry safety.
5. Measure unit sizing and tie-set behavior before changing the 100-candidate default.
6. Add bounded cleanup for expired/revoked sessions and OAuth attempts; handle account deletion separately from alias suppression.
7. Preserve the contribution ledger intentionally with archival/rollups that keep correction and audit semantics; define a terminal policy for pending evidence.
8. Monitor database, WAL, object, and backup bytes; free disk; growth rates; oldest queued work; and unreferenced checkpoint bytes. Define thresholds that slow or pause new leasing before disk exhaustion.
9. After retention exists, measure page reuse and decide whether incremental or offline compaction is needed, including temporary disk and writer-impact costs.

The current local README already states that the delivered operations slice is not a retention policy (`web/local/README.md:89`). This audit confirms that limitation. **The current code cannot claim bounded long-term disk usage.**
