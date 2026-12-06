# Contribution ledger integration contract

The contribution adapter is independent of HTTP routing. The coordinator can wire
the following public read endpoint without adding provider, guest, or account IDs
to its response:

`GET /api/leaderboard/contributions?limit=100`

Read from `ContributionService.readSnapshot(limit)`. Return the snapshot as JSON:

```json
{
  "refreshedAtMs": 1800000000000,
  "rows": [
    {
      "rank": 1,
      "alias": "Example alias",
      "lifetime": { "search": "120", "validation": "4", "total": "124" },
      "last30Days": { "search": "20", "validation": "4", "total": "24" }
    }
  ]
}
```

Credit amounts are exact integer decimal strings. The endpoint is public and does
not require login. It reads only completed bounded snapshots; before the first
completed refresh the handler should return an empty not-ready response. Pending
work is deliberately absent from public rankings. A guest's pending or accepted
history remains available through the authenticated history path.

Account alias writes are authenticated and opt-in. `setAlias(accountId, alias,
optedIn)` invalidates the public snapshot immediately; a later periodic refresh
publishes the new projection. `suppressContributor(identity)` represents account
deletion or attribution suppression and permanently blocks public attribution.
Snapshot refresh is resumable and bounded to 10,000 scanned records per call;
keep invoking it until `readSnapshot` reports the new `refreshedAtMs`.

No accepted Q2 assurance policy or calibrated weight schedule is configured by
default. Callers must keep work pending until an explicit accepted policy version,
assurance evidence references, and a server-assigned pre-dispatch weight version
and exact integer amount are available. The ledger does not infer a numeric
weight or treat replay success alone as eligibility.

Each evidence item also requires a stable `creditUnitId` assigned before dispatch.
Retries and split child jobs must inherit the same ID; independently awardable
work must receive distinct IDs. The ledger atomically reserves each credit unit
once, even when a split produces new job, execution, or delivery IDs.

Guest linking must atomically persist `guest:<guestId> -> accountId` in the
contribution identity projection as part of the account claim transaction. The
SQLite account adapter does this in the same database transaction. The DynamoDB
account adapter accepts `contributionIdentityLinks` and adds that Put item to
the guest claim TransactWriteItems request.
