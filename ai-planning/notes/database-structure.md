# Current SQLite database structure

**Inspected:** 2026-12-08<br>
**Database:** `web/local/data/campaign.sqlite`<br>
**Tables:** 36 application tables

This is a read-only schema inventory of the local database currently used by the server. It describes schema only; it contains no account records, tokens, campaign data, or other row contents. The Mermaid diagram shows declared SQLite foreign keys. The full table DDL and index inventory follow so column types, nullability, defaults, checks, composite keys, and uniqueness are reviewable.

## Sources and scope

- Campaign, run, lease, submission, interval, and replay tables are created and additively migrated in [`local-service.ts`](../../web/local/src/server/local-service.ts#L230).
- Account and guest membership tables are created in [`account-store.ts`](../../web/local/src/auth/account-store.ts#L17).
- Contribution ledger and public snapshot tables are created in [`contribution-store.ts`](../../web/local/src/stores/contribution-store.ts#L12).
- The server opens these stores against the shared database path in [`runtime.ts`](../../web/local/src/server/runtime.ts#L222).
- Email sign-in is optional. If enabled, Better Auth runs its own migrations through [`email-auth.ts`](../../web/local/src/auth/email-auth.ts#L27); those Better Auth-managed tables were not present in the inspected live database and therefore are not included in this snapshot.

Schema versions can evolve as startup migrations run. This document records the database as it existed on the inspection date; recheck it after schema changes or a different database is selected.

## Entity relationship diagram

The diagram includes every declared foreign key. Each arrow points from the referenced parent row to rows that hold the foreign key. Fields shown inside entities are primary keys and foreign-key columns; the full column list is in the DDL section.

```mermaid
erDiagram
    account_sessions {
        TEXT token_hash PK
        TEXT account_id FK
    }
    accounts {
        TEXT account_id PK
    }
    app_accounts {
        TEXT account_id PK
    }
    app_guest_account_memberships {
        TEXT guest_id PK
        TEXT account_id FK
    }
    better_auth_account_mappings {
        TEXT better_auth_user_id PK
        TEXT account_id FK
    }
    campaigns {
        TEXT campaign_id PK
    }
    certified_suffix_ranges {
        TEXT campaign_id PK
        TEXT start_id PK
    }
    contribution_aliases {
        TEXT account_id PK
    }
    contribution_identity_links {
        TEXT identity_key PK
    }
    contribution_ledger {
        TEXT ledger_event_id PK
    }
    contribution_pending {
        TEXT event_id PK
    }
    contribution_snapshot_build {
        TEXT build_key PK
    }
    contribution_snapshot_build_accounts {
        TEXT account_id PK
    }
    contribution_snapshot_build_totals {
        TEXT identity_key PK
    }
    contribution_snapshot_meta {
        TEXT meta_key PK
    }
    contribution_snapshots {
        TEXT snapshot_key PK
    }
    contribution_suppressed {
        TEXT identity_key PK
    }
    guest_account_claims {
        TEXT guest_id PK
        TEXT account_id FK
    }
    guest_account_memberships {
        TEXT guest_id PK
        TEXT account_id FK
    }
    guest_sessions {
        TEXT token_hash PK
        TEXT guest_id FK
    }
    guests {
        TEXT guest_id PK
    }
    jobs {
        TEXT job_id PK
        TEXT run_id FK
        TEXT campaign_id FK
    }
    lease_requests {
        TEXT run_id PK
        TEXT request_id PK
        TEXT job_id FK
    }
    oauth_login_attempts {
        TEXT state_hash PK
        TEXT guest_id FK
    }
    outbox {
        TEXT outbox_id PK
    }
    ready_intervals {
        TEXT ready_id PK
        TEXT campaign_id FK
    }
    replay_jobs {
        TEXT replay_id PK
    }
    replay_schedule {
        INTEGER singleton PK
    }
    replay_witnesses {
        TEXT replay_id PK
    }
    reported_intervals {
        TEXT job_id PK
        TEXT submission_id FK
    }
    returned_jobs {
        TEXT job_id PK
    }
    run_lifecycle {
        TEXT run_id PK
    }
    runs {
        TEXT run_id PK
        TEXT campaign_id FK
        TEXT guest_id FK
    }
    submission_receipts {
        TEXT submission_id PK
        TEXT job_id FK
    }
    submission_replay_claims {
        TEXT submission_id PK
        TEXT replay_id PK
    }
    verified_bests {
        TEXT semantics_revision PK
        INTEGER length PK
        TEXT replay_id FK
    }
    accounts ||--o{ account_sessions : "account_id"
    app_accounts ||--o{ app_guest_account_memberships : "account_id"
    guests ||--o{ app_guest_account_memberships : "guest_id"
    app_accounts ||--o{ better_auth_account_mappings : "account_id"
    campaigns ||--o{ certified_suffix_ranges : "campaign_id"
    accounts ||--o{ guest_account_claims : "account_id"
    guests ||--o{ guest_account_claims : "guest_id"
    accounts ||--o{ guest_account_memberships : "account_id"
    guests ||--o{ guest_account_memberships : "guest_id"
    guests ||--o{ guest_sessions : "guest_id"
    runs ||--o{ jobs : "run_id"
    campaigns ||--o{ jobs : "campaign_id"
    jobs ||--o{ lease_requests : "job_id"
    runs ||--o{ lease_requests : "run_id"
    guests ||--o{ oauth_login_attempts : "guest_id"
    campaigns ||--o{ ready_intervals : "campaign_id"
    replay_jobs ||--o{ replay_witnesses : "replay_id"
    submission_receipts ||--o{ reported_intervals : "submission_id"
    jobs ||--o{ reported_intervals : "job_id"
    jobs ||--o{ returned_jobs : "job_id"
    runs ||--o{ run_lifecycle : "run_id"
    campaigns ||--o{ runs : "campaign_id"
    guests ||--o{ runs : "guest_id"
    jobs ||--o{ submission_receipts : "job_id"
    replay_jobs ||--o{ submission_replay_claims : "replay_id"
    submission_receipts ||--o{ submission_replay_claims : "submission_id"
    replay_jobs ||--o{ verified_bests : "replay_id"
```

## Relationship notes

- `runs` belongs to a `guest` and a `campaign`; `jobs` belongs to a run and campaign. `run_lifecycle` extends a run with lifecycle/stop counters.
- `lease_requests` stores idempotency/request-to-job assignment records. `returned_jobs`, `submission_receipts`, and `reported_intervals` attach return, submission, and report state to a job.
- Submission receipts can generate replay claims. `submission_replay_claims` joins receipts to `replay_jobs`; replay results are recorded in `replay_witnesses` and `verified_bests`.
- Account and guest membership tables have declared foreign keys. Contribution identity, ledger, pending, alias, suppression, snapshot, and build tables mostly store IDs/keys without declared foreign keys; those links are managed by application logic.
- `contribution_identity_links` is created by the account store with `identity_kind = 'guest'` and no FK on `account_id`. The contribution store also contains an `IF NOT EXISTS` definition for that table, but it does not replace the already-created table.
- SQLite foreign-key declarations are part of the schema; enforcement is connection-scoped and is explicitly enabled on the domain and account store connections. No `ON DELETE CASCADE` behavior is declared.

## Complete table definitions

These `CREATE TABLE` statements were read from SQLite `sqlite_master`, so they reflect the live schema after startup migrations rather than only the initial table declarations in source.

### `account_sessions`

```sql
CREATE TABLE account_sessions (
        token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64),
        account_id TEXT NOT NULL REFERENCES accounts(account_id),
        created_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        revoked_at_ms INTEGER
      );
```

### `accounts`

```sql
CREATE TABLE accounts (
        account_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        UNIQUE (provider, issuer, subject)
      );
```

### `app_accounts`

```sql
CREATE TABLE app_accounts (
        account_id TEXT PRIMARY KEY,
        created_at_ms INTEGER NOT NULL
      );
```

### `app_guest_account_memberships`

```sql
CREATE TABLE app_guest_account_memberships (
        guest_id TEXT PRIMARY KEY REFERENCES guests(guest_id),
        account_id TEXT NOT NULL REFERENCES app_accounts(account_id),
        claimed_at_ms INTEGER NOT NULL
      );
```

### `better_auth_account_mappings`

```sql
CREATE TABLE better_auth_account_mappings (
        better_auth_user_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL REFERENCES app_accounts(account_id),
        created_at_ms INTEGER NOT NULL
      );
```

### `campaigns`

```sql
CREATE TABLE campaigns (
        campaign_id TEXT PRIMARY KEY,
        length INTEGER NOT NULL,
        next_id TEXT NOT NULL,
        semantics_revision TEXT NOT NULL,
        build_id TEXT NOT NULL
      );
```

### `certified_suffix_ranges`

```sql
CREATE TABLE certified_suffix_ranges (
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        start_id TEXT NOT NULL,
        end_id TEXT NOT NULL,
        representative_id TEXT NOT NULL,
        candidate_count TEXT NOT NULL,
        proof_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        score TEXT NOT NULL,
        recorded_at_ms INTEGER NOT NULL,
        PRIMARY KEY (campaign_id, start_id)
      );
```

### `contribution_aliases`

```sql
CREATE TABLE contribution_aliases (
        account_id TEXT PRIMARY KEY, alias TEXT, opted_in INTEGER NOT NULL CHECK(opted_in IN (0,1)), deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1))
      );
```

### `contribution_identity_links`

```sql
CREATE TABLE contribution_identity_links (
        identity_key TEXT PRIMARY KEY, identity_kind TEXT NOT NULL CHECK(identity_kind = 'guest'), account_id TEXT NOT NULL
      );
```

### `contribution_ledger`

```sql
CREATE TABLE contribution_ledger (
        ledger_event_id TEXT PRIMARY KEY, source_event_id TEXT NOT NULL UNIQUE, adjustment_of TEXT,
        identity_key TEXT NOT NULL, identity_kind TEXT NOT NULL CHECK(identity_kind IN ('guest','account')),
        category TEXT NOT NULL CHECK(category IN ('search','validation')), amount TEXT NOT NULL, job_id TEXT, execution_id TEXT,
        occurred_at_ms INTEGER NOT NULL, weight_version TEXT, policy_version TEXT NOT NULL, evidence_refs_json TEXT NOT NULL, credit_unit_id TEXT
      );
```

### `contribution_pending`

```sql
CREATE TABLE contribution_pending (
        event_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, execution_id TEXT NOT NULL, identity_key TEXT NOT NULL,
        identity_kind TEXT NOT NULL CHECK(identity_kind IN ('guest','account')), category TEXT NOT NULL CHECK(category IN ('search','validation')),
        occurred_at_ms INTEGER NOT NULL, weight_version TEXT, assigned_amount TEXT, policy_version TEXT, evidence_refs_json TEXT NOT NULL, credit_unit_id TEXT
      );
```

### `contribution_snapshot_build`

```sql
CREATE TABLE contribution_snapshot_build (
        build_key TEXT PRIMARY KEY CHECK(build_key='public'), phase TEXT NOT NULL, last_rowid INTEGER NOT NULL,
        max_rowid INTEGER NOT NULL, cursor TEXT NOT NULL, top_rows_json TEXT NOT NULL, now_ms INTEGER NOT NULL, limit_rows INTEGER NOT NULL, revision INTEGER NOT NULL
      );
```

### `contribution_snapshot_build_accounts`

```sql
CREATE TABLE contribution_snapshot_build_accounts (
        account_id TEXT PRIMARY KEY, alias TEXT NOT NULL, search TEXT NOT NULL, validation TEXT NOT NULL,
        recent_search TEXT NOT NULL, recent_validation TEXT NOT NULL
      );
```

### `contribution_snapshot_build_totals`

```sql
CREATE TABLE contribution_snapshot_build_totals (
        identity_key TEXT PRIMARY KEY, identity_kind TEXT NOT NULL, search TEXT NOT NULL, validation TEXT NOT NULL,
        recent_search TEXT NOT NULL, recent_validation TEXT NOT NULL
      );
```

### `contribution_snapshot_meta`

```sql
CREATE TABLE contribution_snapshot_meta (
        meta_key TEXT PRIMARY KEY CHECK(meta_key='public'), revision INTEGER NOT NULL
      );
```

### `contribution_snapshots`

```sql
CREATE TABLE contribution_snapshots (
        snapshot_key TEXT PRIMARY KEY CHECK(snapshot_key = 'public'), refreshed_at_ms INTEGER NOT NULL, rows_json TEXT NOT NULL,
        memberships_json TEXT NOT NULL DEFAULT '[]'
      );
```

### `contribution_suppressed`

```sql
CREATE TABLE contribution_suppressed (
        identity_key TEXT PRIMARY KEY, identity_kind TEXT NOT NULL
      );
```

### `guest_account_claims`

```sql
CREATE TABLE guest_account_claims (
        guest_id TEXT PRIMARY KEY REFERENCES guests(guest_id),
        account_id TEXT NOT NULL UNIQUE REFERENCES accounts(account_id),
        claimed_at_ms INTEGER NOT NULL
      );
```

### `guest_account_memberships`

```sql
CREATE TABLE guest_account_memberships (
        guest_id TEXT PRIMARY KEY REFERENCES guests(guest_id),
        account_id TEXT NOT NULL REFERENCES accounts(account_id),
        claimed_at_ms INTEGER NOT NULL
      );
```

### `guest_sessions`

```sql
CREATE TABLE guest_sessions (
        token_hash TEXT PRIMARY KEY,
        guest_id TEXT NOT NULL REFERENCES guests(guest_id),
        created_at_ms INTEGER NOT NULL
      );
```

### `guests`

```sql
CREATE TABLE guests (
        guest_id TEXT PRIMARY KEY,
        created_at_ms INTEGER NOT NULL
      );
```

### `jobs`

```sql
CREATE TABLE jobs (
        job_id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        run_id TEXT NOT NULL REFERENCES runs(run_id),
        length INTEGER NOT NULL,
        start_id TEXT NOT NULL,
        end_id TEXT NOT NULL,
        generation TEXT NOT NULL,
        lease_token TEXT NOT NULL,
        lease_expires_at_ms INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('leased', 'submitted')),
        semantics_revision TEXT NOT NULL,
        build_id TEXT NOT NULL,
        reservation_owner_id TEXT,
        CHECK (start_id <> end_id)
      );
```

### `lease_requests`

```sql
CREATE TABLE lease_requests (
        run_id TEXT NOT NULL REFERENCES runs(run_id),
        request_id TEXT NOT NULL,
        job_id TEXT NOT NULL REFERENCES jobs(job_id),
        generation TEXT NOT NULL,
        lease_token TEXT NOT NULL,
        lease_expires_at_ms INTEGER NOT NULL,
        PRIMARY KEY (run_id, request_id)
      );
```

### `oauth_login_attempts`

```sql
CREATE TABLE oauth_login_attempts (
        state_hash TEXT PRIMARY KEY CHECK (length(state_hash) = 64),
        provider TEXT NOT NULL CHECK (provider IN ('google', 'github')),
        expected_origin TEXT NOT NULL,
        guest_id TEXT REFERENCES guests(guest_id),
        guest_session_token_hash TEXT CHECK (guest_session_token_hash IS NULL OR length(guest_session_token_hash) = 64),
        code_verifier TEXT NOT NULL,
        nonce TEXT,
        expires_at_ms INTEGER NOT NULL,
        consumed_at_ms INTEGER,
        CHECK ((guest_id IS NULL) = (guest_session_token_hash IS NULL))
      );
```

### `outbox`

```sql
CREATE TABLE outbox (
        outbox_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        dispatched_at_ms INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );
```

### `ready_intervals`

```sql
CREATE TABLE ready_intervals (
        ready_id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        start_id TEXT NOT NULL,
        end_id TEXT NOT NULL,
        generation TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
```

### `replay_jobs`

```sql
CREATE TABLE replay_jobs (
        replay_id TEXT PRIMARY KEY,
        semantics_revision TEXT NOT NULL,
        length INTEGER NOT NULL,
        candidate_id TEXT NOT NULL,
        claimed_score TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'replayed', 'rejected')),
        generation INTEGER NOT NULL,
        attempts INTEGER NOT NULL,
        failure_count INTEGER NOT NULL DEFAULT 0,
        ready_order INTEGER NOT NULL DEFAULT 0,
        checkpoint BLOB,
        checkpoint_ref_json TEXT,
        checkpoint_revision INTEGER NOT NULL DEFAULT 0,
        next_attempt_at_ms INTEGER NOT NULL,
        execution_lease_token TEXT,
        execution_lease_expires_at_ms INTEGER,
        actual_score TEXT,
        termination TEXT,
        steps TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        UNIQUE (semantics_revision, length, candidate_id, claimed_score)
      );
```

### `replay_schedule`

```sql
CREATE TABLE replay_schedule (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), next_order INTEGER NOT NULL
    );
```

### `replay_witnesses`

```sql
CREATE TABLE replay_witnesses (
        replay_id TEXT PRIMARY KEY REFERENCES replay_jobs(replay_id),
        actual_score TEXT NOT NULL,
        steps TEXT NOT NULL,
        replayed_at_ms INTEGER NOT NULL
      );
```

### `reported_intervals`

```sql
CREATE TABLE reported_intervals (
        job_id TEXT PRIMARY KEY REFERENCES jobs(job_id),
        submission_id TEXT NOT NULL UNIQUE REFERENCES submission_receipts(submission_id),
        start_id TEXT NOT NULL,
        end_id TEXT NOT NULL,
        outcomes_json TEXT NOT NULL,
        best_score TEXT,
        winner_count INTEGER NOT NULL,
        recorded_at_ms INTEGER NOT NULL
      );
```

### `returned_jobs`

```sql
CREATE TABLE returned_jobs (
        job_id TEXT PRIMARY KEY REFERENCES jobs(job_id),
        returned_at_ms INTEGER NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('expired', 'stopped', 'run-expired'))
      );
```

### `run_lifecycle`

```sql
CREATE TABLE run_lifecycle (
        run_id TEXT PRIMARY KEY REFERENCES runs(run_id),
        state TEXT NOT NULL CHECK (state IN ('created', 'active', 'paused', 'stopped', 'expired', 'completed')),
        stop_condition TEXT NOT NULL CHECK (stop_condition IN ('manual', 'count', 'duration', 'deadline')),
        duration_ms INTEGER,
        deadline_at_ms INTEGER,
        expires_at_ms INTEGER,
        outstanding_units INTEGER NOT NULL DEFAULT 0,
        outstanding_candidates TEXT NOT NULL DEFAULT '0'
      , submitted_candidates TEXT NOT NULL DEFAULT '0');
```

### `runs`

```sql
CREATE TABLE runs (
        run_id TEXT PRIMARY KEY,
        guest_id TEXT NOT NULL REFERENCES guests(guest_id),
        campaign_id TEXT NOT NULL REFERENCES campaigns(campaign_id),
        candidate_allowance TEXT NOT NULL,
        allocated_candidates TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('created', 'active')),
        created_at_ms INTEGER NOT NULL
      );
```

### `submission_receipts`

```sql
CREATE TABLE submission_receipts (
        submission_id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL UNIQUE REFERENCES jobs(job_id),
        generation TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        received_at_ms INTEGER NOT NULL
      );
```

### `submission_replay_claims`

```sql
CREATE TABLE submission_replay_claims (
        submission_id TEXT NOT NULL REFERENCES submission_receipts(submission_id),
        replay_id TEXT NOT NULL REFERENCES replay_jobs(replay_id),
        candidate_id TEXT NOT NULL,
        claimed_score TEXT NOT NULL,
        PRIMARY KEY (submission_id, replay_id)
      );
```

### `verified_bests`

```sql
CREATE TABLE verified_bests (
        semantics_revision TEXT NOT NULL,
        length INTEGER NOT NULL,
        candidate_id TEXT NOT NULL,
        score TEXT NOT NULL,
        replay_id TEXT NOT NULL REFERENCES replay_jobs(replay_id),
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (semantics_revision, length)
      );
```

## Index inventory

Includes explicit lookup indexes and SQLite auto-indexes backing primary-key or unique constraints. `partial` marks a filtered index.

| Table | Index | Unique | Origin | Partial | Columns / definition |
| --- | --- | ---: | --- | ---: | --- |
| `account_sessions` | `account_sessions_by_account` | no | c | no | `CREATE INDEX account_sessions_by_account ON account_sessions(account_id)` |
| `account_sessions` | `sqlite_autoindex_account_sessions_1` | yes | pk | no | ``token_hash`` |
| `accounts` | `sqlite_autoindex_accounts_2` | yes | u | no | ``provider`, `issuer`, `subject`` |
| `accounts` | `sqlite_autoindex_accounts_1` | yes | pk | no | ``account_id`` |
| `app_accounts` | `sqlite_autoindex_app_accounts_1` | yes | pk | no | ``account_id`` |
| `app_guest_account_memberships` | `app_guest_account_memberships_by_account` | no | c | no | `CREATE INDEX app_guest_account_memberships_by_account
        ON app_guest_account_memberships(account_id, guest_id)` |
| `app_guest_account_memberships` | `sqlite_autoindex_app_guest_account_memberships_1` | yes | pk | no | ``guest_id`` |
| `better_auth_account_mappings` | `better_auth_account_mappings_by_account` | no | c | no | `CREATE INDEX better_auth_account_mappings_by_account
        ON better_auth_account_mappings(account_id, better_auth_user_id)` |
| `better_auth_account_mappings` | `sqlite_autoindex_better_auth_account_mappings_1` | yes | pk | no | ``better_auth_user_id`` |
| `campaigns` | `sqlite_autoindex_campaigns_1` | yes | pk | no | ``campaign_id`` |
| `certified_suffix_ranges` | `sqlite_autoindex_certified_suffix_ranges_1` | yes | pk | no | ``campaign_id`, `start_id`` |
| `contribution_aliases` | `sqlite_autoindex_contribution_aliases_1` | yes | pk | no | ``account_id`` |
| `contribution_identity_links` | `sqlite_autoindex_contribution_identity_links_1` | yes | pk | no | ``identity_key`` |
| `contribution_ledger` | `contribution_ledger_credit_unit` | yes | c | yes | `CREATE UNIQUE INDEX contribution_ledger_credit_unit ON contribution_ledger(credit_unit_id) WHERE adjustment_of IS NULL AND credit_unit_id IS NOT NULL` |
| `contribution_ledger` | `contribution_ledger_by_time` | no | c | no | `CREATE INDEX contribution_ledger_by_time ON contribution_ledger(occurred_at_ms)` |
| `contribution_ledger` | `sqlite_autoindex_contribution_ledger_2` | yes | u | no | ``source_event_id`` |
| `contribution_ledger` | `sqlite_autoindex_contribution_ledger_1` | yes | pk | no | ``ledger_event_id`` |
| `contribution_pending` | `sqlite_autoindex_contribution_pending_1` | yes | pk | no | ``event_id`` |
| `contribution_snapshot_build` | `sqlite_autoindex_contribution_snapshot_build_1` | yes | pk | no | ``build_key`` |
| `contribution_snapshot_build_accounts` | `sqlite_autoindex_contribution_snapshot_build_accounts_1` | yes | pk | no | ``account_id`` |
| `contribution_snapshot_build_totals` | `sqlite_autoindex_contribution_snapshot_build_totals_1` | yes | pk | no | ``identity_key`` |
| `contribution_snapshot_meta` | `sqlite_autoindex_contribution_snapshot_meta_1` | yes | pk | no | ``meta_key`` |
| `contribution_snapshots` | `sqlite_autoindex_contribution_snapshots_1` | yes | pk | no | ``snapshot_key`` |
| `contribution_suppressed` | `sqlite_autoindex_contribution_suppressed_1` | yes | pk | no | ``identity_key`` |
| `guest_account_claims` | `sqlite_autoindex_guest_account_claims_2` | yes | u | no | ``account_id`` |
| `guest_account_claims` | `sqlite_autoindex_guest_account_claims_1` | yes | pk | no | ``guest_id`` |
| `guest_account_memberships` | `guest_account_memberships_by_account` | no | c | no | `CREATE INDEX guest_account_memberships_by_account
        ON guest_account_memberships(account_id, guest_id)` |
| `guest_account_memberships` | `sqlite_autoindex_guest_account_memberships_1` | yes | pk | no | ``guest_id`` |
| `guest_sessions` | `sqlite_autoindex_guest_sessions_1` | yes | pk | no | ``token_hash`` |
| `guests` | `sqlite_autoindex_guests_1` | yes | pk | no | ``guest_id`` |
| `jobs` | `jobs_outstanding_by_reservation_owner` | no | c | no | `CREATE INDEX jobs_outstanding_by_reservation_owner ON jobs(reservation_owner_id, state, job_id)` |
| `jobs` | `jobs_expired_global` | no | c | no | `CREATE INDEX jobs_expired_global
        ON jobs(state, lease_expires_at_ms, job_id)` |
| `jobs` | `jobs_outstanding_global` | no | c | no | `CREATE INDEX jobs_outstanding_global
        ON jobs(state, run_id, job_id)` |
| `jobs` | `jobs_outstanding_by_run` | no | c | no | `CREATE INDEX jobs_outstanding_by_run
        ON jobs(run_id, state, job_id)` |
| `jobs` | `jobs_expired_by_run` | no | c | no | `CREATE INDEX jobs_expired_by_run
        ON jobs(run_id, state, lease_expires_at_ms)` |
| `jobs` | `sqlite_autoindex_jobs_1` | yes | pk | no | ``job_id`` |
| `lease_requests` | `sqlite_autoindex_lease_requests_1` | yes | pk | no | ``run_id`, `request_id`` |
| `oauth_login_attempts` | `oauth_login_attempts_by_expiry` | no | c | no | `CREATE INDEX oauth_login_attempts_by_expiry ON oauth_login_attempts(expires_at_ms)` |
| `oauth_login_attempts` | `sqlite_autoindex_oauth_login_attempts_1` | yes | pk | no | ``state_hash`` |
| `outbox` | `outbox_ingestion_due` | no | c | no | `CREATE INDEX outbox_ingestion_due ON outbox(kind, dispatched_at_ms, next_attempt_at_ms, created_at_ms)` |
| `outbox` | `sqlite_autoindex_outbox_1` | yes | pk | no | ``outbox_id`` |
| `ready_intervals` | `ready_intervals_by_campaign` | no | c | no | `CREATE INDEX ready_intervals_by_campaign
        ON ready_intervals(campaign_id, created_at_ms, ready_id)` |
| `ready_intervals` | `sqlite_autoindex_ready_intervals_1` | yes | pk | no | ``ready_id`` |
| `replay_jobs` | `replay_jobs_fair_ready` | no | c | no | `CREATE INDEX replay_jobs_fair_ready ON replay_jobs(state, next_attempt_at_ms, ready_order, replay_id)` |
| `replay_jobs` | `sqlite_autoindex_replay_jobs_2` | yes | u | no | ``semantics_revision`, `length`, `candidate_id`, `claimed_score`` |
| `replay_jobs` | `sqlite_autoindex_replay_jobs_1` | yes | pk | no | ``replay_id`` |
| `replay_witnesses` | `sqlite_autoindex_replay_witnesses_1` | yes | pk | no | ``replay_id`` |
| `reported_intervals` | `sqlite_autoindex_reported_intervals_2` | yes | u | no | ``submission_id`` |
| `reported_intervals` | `sqlite_autoindex_reported_intervals_1` | yes | pk | no | ``job_id`` |
| `returned_jobs` | `sqlite_autoindex_returned_jobs_1` | yes | pk | no | ``job_id`` |
| `run_lifecycle` | `run_lifecycle_by_expiry` | no | c | no | `CREATE INDEX run_lifecycle_by_expiry ON run_lifecycle(state, expires_at_ms, run_id)` |
| `run_lifecycle` | `sqlite_autoindex_run_lifecycle_1` | yes | pk | no | ``run_id`` |
| `runs` | `sqlite_autoindex_runs_1` | yes | pk | no | ``run_id`` |
| `submission_receipts` | `submission_receipts_by_job_received` | no | c | no | `CREATE INDEX submission_receipts_by_job_received
        ON submission_receipts(job_id, received_at_ms, submission_id)` |
| `submission_receipts` | `sqlite_autoindex_submission_receipts_2` | yes | u | no | ``job_id`` |
| `submission_receipts` | `sqlite_autoindex_submission_receipts_1` | yes | pk | no | ``submission_id`` |
| `submission_replay_claims` | `sqlite_autoindex_submission_replay_claims_1` | yes | pk | no | ``submission_id`, `replay_id`` |
| `verified_bests` | `sqlite_autoindex_verified_bests_1` | yes | pk | no | ``semantics_revision`, `length`` |
