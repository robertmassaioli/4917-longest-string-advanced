# 018: Build a browser website for volunteer GPU and CPU search

## Open questions

### Q2. How should we detect omitted winners without repeating all work on the server?

**Why it matters:** Server replay of every returned winner is required and
accepted. The remaining decision concerns completeness: a browser can return
a valid low-scoring program or claim there were no halts while omitting a
better program. Server replay alone cannot discover the omitted candidate.

**Worked example:** A guest reports a valid score of 100 but omits a program
scoring 200 in the same interval. Winner replay succeeds. Declaring the
interval independently verified on that basis would be incorrect.

**Options:**

- **A — Reported coverage with sampled audits:** Replay every submitted winner
  and independently recompute a random 5% of reported intervals initially.
  Publish reported and audited coverage separately; do not claim a proven
  exhaustive optimum from sampled checks.
- **B — Trusted recomputation of every interval:** Require full recomputation
  by a trusted evaluator before counting coverage as independently checked.
  Stronger assurance, but potentially duplicates the entire compute cost.
- **C — Volunteer replication with bounded trusted checks:** Assign each
  interval independently to two volunteers, replay their returned winners on
  the server, and require matching normalized complete summaries. Escalate
  disagreement to another volunteer and, when necessary, a trusted worker.
  Use a measured, budgeted trusted sample as an additional check. This roughly
  doubles volunteer work instead of server search compute, but colluding or
  attacker-controlled identities can still agree on a false report.
- **D — Adaptive volunteer replication:** Start new workers at option C's
  full replication, then automatically reduce the fraction of independently
  replicated intervals as checked evidence accumulates. Retain unpredictable
  checks, bounded trusted audits, and a nonzero checking floor. Public
  Contribution Credit measures accepted work; a separate Reliability record
  controls checking. This saves volunteer compute at the cost of accepting
  some intervals without independent recomputation.

**Recommendation: D — Adaptive volunteer replication.** This incorporates the
proposed automatic reputation mechanism while retaining C for new or suspect
workers. The policy and numerical thresholds below remain proposed, not yet
accepted. Label single-report acceptance, replica agreement, and trusted audits
separately; none becomes mathematical proof through reputation. Budget the
trusted sample from measurements; 5% in option A and the cost examples is not
the recommended default. For a strict completeness claim, require trusted
full coverage or a separately validated proof/certificate
scheme; see “Detecting omitted winners” below.

### Q4. What should happen when verification demand exceeds its operating budget?

**Why it matters:** Q3 retains the 5,000-session capacity target, while accepted
Q5 fixes the initial public host to a US$4/month Basic Droplet. Browser
computation is donated, but trusted replay/audits consume the host's limited
CPU, memory, and storage. The overload response must preserve validation.

**Worked example:** At 1,000 completion units per second, a 5% audit sample
creates 50 audit units per second. If native CPU recomputation averages 20
seconds per unit, audits alone require roughly 1,000 concurrent executions to
keep up. Reserving only 100 audit executions creates a growing backlog even
though the API handles the visitors successfully. These service times are an
illustration, not measured performance.

**Options:**

- **A — Bounded verification with backpressure:** Set worker concurrency and
  queue-age limits from load tests and the approved service budget. Keep
  acknowledged work durable; slow new assignments when verification cannot
  keep up. Existing visitors retain Pause and Stop access.
- **B — Scale verification to match arrivals after an explicit host decision:**
  Change the selected hosting/capacity budget before adding resources. This
  can reduce waiting but is not authorized by choosing the smallest Droplet.

**Recommendation: A — Bounded verification with backpressure.** Respect Q5's
fixed initial host and measure its gap, if any, against Q3. Keep excess work
waiting and results pending rather than silently reducing checks, accepting
unverified scores, or purchasing more resources. Obtain worker/queue limits
from measurements before deployment. Q3's former US$100 pilot ceiling does
not apply; Q5 supplies the selected base server price.

**Status:** Step 1 implemented and WebGPU-validated in Playwright Chromium

**Created:** 2026-12-05

**Updated:** 2026-12-08

**Implementation status:** Step 1's exact candidate codec/range module,
resumable native evaluator, single-worker WASM build, WGSL evaluator, browser
search, and WebGPU correctness checks are implemented. The length-16 local
allocator now issues only complete `16^9` suffix ranges for one seven-nibble
prefix; run allowances must be whole ranges, and clients cannot request or
receive a shorter lease. The local allocator also skips only the currently
checked proof-backed zero-score suffix families. The local service has SQLite
state, durable run/lease/receipt handling, native replay, OAuth login plumbing,
and a browser UI. The AWS profile has Lambda/DynamoDB adapters for guest runs,
result ingestion/replay, accounts, and contribution storage. Its lease path
enforces complete length-16 ranges and its allocator emits prefix-bounded
inventory, but certified suffix screening and READY_INTERVAL consumption
remain incomplete.
This checkpoint adds public contribution snapshot reads and bounded snapshot
refresh in both profiles: local refresh is guarded on a 60-second timer, and
AWS uses a separate one-minute scheduled Lambda. Credit awards remain disabled
pending the open policy decisions.

Proposal 018 is **not complete**. The full local/Droplet operational profile,
retention and disk controls, saved account preferences/history/deletion and
public alias management, complete campaign/account UI, deployment parity, and
capacity validation remain unfinished or unproven. No 5,000-session capacity
claim or Droplet deployment has been made. Q2 and Q4 remain open. See the
[SQLite storage growth audit](019-sqlite-storage-growth-audit.md) for the
current unbounded-retention finding. See [the browser evaluator
README](../web/browser/README.md), [the initial CPU performance
baseline](../web/browser/benchmarks/INITIAL_BASELINE.md), [the initial WebGPU
measurements](../web/browser/benchmarks/WEBGPU_BASELINE.md), and [length 7–8
measurements](../web/browser/benchmarks/WEBGPU_LENGTH_7_8.md) for browser setup
and performance results.

### Current implementation checkpoint (2026-12-08)

- [x] A length-16 client assignment is exactly one aligned seven-prefix plus
  the full nine-nibble suffix (`16^9` candidates).
- [x] Length-16 run allowances are whole candidate ranges; run setup counts
  ranges and the browser always requests the fixed full range.
- [x] Local representative screening skips the two certified score-zero
  suffix families; unsupported representatives still go to clients.
- [x] AWS lease issuance refuses partial length-16 assignments, with full-range
  allocation chunks under the configured shard layout.
- [ ] Implement and persist the full generalizer/certificate pipeline in AWS,
  including per-length winner-family aggregation and exact represented counts.
- [ ] Complete AWS READY_INTERVAL notification consumption and recovery so
  allocated ready ranges reliably reach lease requests.
- [ ] Expand local representative screening beyond the two currently handled
  proof-backed patterns, ensuring only independently certified families are
  skipped.
- [ ] Implement bounded complete-range result summaries/receipts so one
  `16^9` range can be reported and validated without unbounded winner payloads.
- [ ] Finish Proposal 018's local/AWS parity, durability, retention, account,
  overload, performance, and selected-host acceptance checks below.

## Summary

Build a website where anyone can contribute to the 4917 exhaustive search by
clicking **Solve**. Signing in is optional. The browser downloads the evaluator
automatically and uses WebGPU when available, with a CPU/WebAssembly evaluator
when GPU execution is unavailable or the visitor selects CPU mode. Both solve
the same mathematical problem with the same correctness rules.

Before starting, visitors choose a candidate-range limit, an elapsed duration, an
absolute stopping time, or manual stopping. They can pause, stop, or leave at
any point. The coordinator preserves acknowledged completed work and reassigns
unfinished work. Participation never starts merely because someone opens the
page, signs in, or returns after a browser restart.

The first release includes the browser client, exact resumable evaluation,
range allocation, guest sessions, optional accounts, durable result handling,
and public campaign progress and contributor leaderboard views. The complete
server must run both on a local computer and in an AWS Lambda deployment,
using shared application logic.

## Deployment and capacity decisions

**Q1 is accepted: option A, Google and GitHub login.** Offer both providers
using a maintained authentication library and their supported authorization
flows. Accounts remain optional; guests can use Solve and all stop modes.
Provider credentials and callback configuration are launch dependencies, and
provider outages must not block guest participation. This decision applies to
both the local and AWS deployment profiles, with appropriate callback origins.

**Q2 is partially accepted: server replay of every returned winner is required.**
Confirm each winner's canonical execution and exact output score before
publishing it as validated. Q2 remains open for the separate omitted-winner
and completeness policy; no replication or sampling option has been accepted.

**A public contributor leaderboard is required.** Use the proposed public name
**Contribution Credit**, shortened to **Credits** in the interface. Keep
scheduling Reliability separate from this public contribution measure. Public
attribution uses an opted-in alias; participation does not require exposing a
real name. Adaptive checking is the Q2 recommendation, with its thresholds
still subject to acceptance and measurement.

**Q3 option B remains the capacity target: 5,000 simultaneously solving
browser sessions.** The selected smallest Droplet below is now the fixed
initial hosting constraint. Its ability to meet that target is unproven.
Load-test it, publish measured sustainable capacity, and wait-list excess
work. Do not claim the target is met, silently replace the target with a
smaller one, or provision a larger machine automatically. If the selected
host cannot meet the target, record the conflict for an explicit capacity
or hardware decision before claiming a 5,000-session launch.

**Q5 is accepted: option C, self-host on the smallest DigitalOcean Basic
Droplet.** The selected Regular Basic plan is **512 MiB RAM, one shared vCPU,
10 GiB SSD, and 500 GiB included transfer**, listed at **US$0.00595/hour with
a US$4 monthly cap**, checked on 5 December 2026. Source:
[DigitalOcean Basic Droplet pricing](https://www.digitalocean.com/pricing/droplets#basic-droplets).
This is the default public server for the website, API, durable queues/state,
and bounded winner verification. The base price excludes optional backups,
additional storage/transfer, domain costs, and applicable tax. No larger VM,
managed database, external paid queue, or AWS runtime is part of the default
operating cost. Selecting this plan authorizes the design, not provisioning.

**Two complete deployment profiles are required.** The local profile runs the
API, allocator, queues, persistent state, verification, audits, aggregation,
recovery, and website on the owner's computer. It needs no AWS account,
credentials, Lambda, SQS, DynamoDB, or internet connection for guest operation
after the local artifacts and dependencies have been built/downloaded.
It is a functioning standalone service, not a mock UI or a local HTTP wrapper
that still depends on cloud queues.

The AWS profile can run all custom backend compute on Lambda, using API
Gateway, SQS, DynamoDB, S3, CloudFront, and EventBridge Scheduler. This complete
Lambda profile remains a required supported deployment. The browser performs
volunteer GPU/CPU search in both modes. The same portable worker runtime can
run on the selected DigitalOcean host using the local/self-hosted adapter.
The complete Lambda profile remains supported for portability, but it is not
the selected default hosting model and must not incur runtime charges unless
explicitly deployed.

For the AWS profile, use one AWS Region for authoritative campaign state and
queues at launch, with global static delivery through CloudFront. Durable work records
are the source of truth; queue messages are retryable notifications. The design
does not pre-enqueue the `2^64` candidate space or keep a Lambda invocation
alive for the duration of a visitor's session.

## Required local runtime and deployment portability

### Default public deployment on the smallest Basic Droplet

Use the local/self-hosted adapter as the default DigitalOcean runtime:

```mermaid
flowchart LR
    Browser[Volunteer browser WebGPU or WASM] <-->|HTTPS short requests| TLS[TLS and static files]
    subgraph Droplet[One Basic Droplet: 512 MiB and one shared vCPU]
        TLS --> API[API and scheduler process]
        API <--> Store[(SQLite state and durable job queues)]
        Store --> Replay[One bounded native verification worker]
        Replay --> Store
        API --> Objects[Local manifests and checkpoints]
    end
```

Serve the built site and HTTPS API from this host with a small reverse proxy
or equivalent TLS termination. Use short requests and cached/versioned static
assets rather than keeping a WebSocket or long-poll connection open for each
visitor. The SQLite queue tables implement the same allocation, ready-range,
result, winner-replay, audit, and aggregation stages as the AWS queues. Keep
the application outbox atomic with state changes; one supervised process can
dispatch those logical queues without a fleet of resident role processes.

Build frontend assets, dependencies, and the Linux server/evaluator package
off-host, then deploy artifacts. Running a compiler or container-image build
on the 512 MiB production machine is not the deployment requirement. Support
native supervised processes on the Droplet; Docker Compose remains a local
convenience, not an extra daemon required on the smallest public host.

Keep database page/cache sizes, Node heap/RSS, request bodies, upload buffers,
open connections, logs, and in-flight jobs bounded. Stream larger manifests
to disk rather than loading them all into memory. Measure total system memory
under load; the release test must demonstrate headroom below 512 MiB with TLS,
API, SQLite, and verification active. No component may assume the larger
Lambda examples' 2 GB memory allocation is available on this machine.

Run at most one native verifier at a time initially, at lower scheduling
priority with a configured CPU duty budget and short cooperative slices.
Prioritize winner replay over optional bulk audits. Pause trusted job dispatch
when interactive latency or memory pressure crosses the measured threshold;
retain jobs durably and show pending verification. User-required winner replay
is never bypassed. Q2 still determines which completeness checks are required;
this host choice does not select or weaken that policy.

Maintain limits on pending receipts, due jobs, retained manifests, WAL growth,
and log rotation within the 10 GiB disk. Stop accepting new work before durable
storage is exhausted. A 202 receipt still requires durable storage first.
Preserve acknowledged campaign evidence; do not delete it to make room for
unacknowledged new work. Provide consistent backup/export and restore to an
operator-selected off-host destination, with its storage cost stated separately.

Use a waiting state and retry delays when the host cannot accept more work.
Pause/Stop and access to existing run status must stay responsive under that
load. Do not automatically spill verification into Lambda, add Droplets,
upgrade the plan, or buy managed services. The selected base cost is US$4/month,
not a promise that all optional services and internet traffic remain free.

### Shared adapters and local operation

Separate evaluator semantics, candidate codecs, scheduling policy, run limits,
lease transitions, receipt validation, assurance rules, and aggregation into
shared modules. Lambda event handlers and the local HTTP/worker processes are
thin adapters around these modules. Browser HTTP contracts and versioned job
envelopes are identical across hosts. Domain types must not expose an SQS
receipt handle, DynamoDB item shape, or Lambda context as their identity.

Define explicit interfaces for transactional state/ledger writes, durable
queue delivery and acknowledgment, immutable object storage, identity/session
handling, and time/scheduled dispatch. The critical transaction boundary is
the state change plus its outbox event. Both state adapters must implement
that atomically; do not pretend that a generic database write and an unrelated
queue publish form one transaction.

| Capability | Local and self-hosted profile | AWS Lambda profile |
| --- | --- | --- |
| Website and HTTP API | Node.js server serving the built site and shared API handlers | S3/CloudFront plus API Gateway and Lambda handlers |
| Transactional records | SQLite WAL with exact text IDs, unique keys, and transactions | DynamoDB conditional transactions and exact encodings |
| Durable queues | SQLite job/outbox tables with atomic claiming and visibility leases | SQS Standard queues with the same logical job envelopes |
| Objects and checkpoints | Persistent local filesystem, immutable IDs/hashes, atomic writes | Versioned S3 objects with hashes and immutable references |
| Worker execution | Supervised Node processes plus the native resumable C++ evaluator | SQS-triggered Lambda adapters plus the same evaluator |
| Scheduled recovery | Supervised periodic process using durable due-job records | EventBridge Scheduler and recovery/dispatch Lambda |
| Guest/login sessions | Same guest and provider flows, configurable localhost callbacks | Same flows through the deployed HTTPS origin |

Provide a documented one-command local start, illustratively
`docker compose --profile local up --build`, with persistent database/object
volumes and published `localhost` URL. Ship ARM64 images for Apple silicon
and x86-64 images for other supported servers. The local C++ build must run
inside the selected host/container architecture. Shutdown/restart preserves
accepted work, receipts, jobs, and checkpoints. The normal stop command must
not delete volumes or reset campaign state.

Use SQLite WAL for the local and single-Droplet state/queue adapter, avoiding
an additional database daemon on the 512 MiB server. Persist state transitions,
credit/coverage records, and outbox rows in the same database transaction.
Claim work using short `BEGIN IMMEDIATE` transactions and conditional
`UPDATE ... RETURNING`, with job generations, visibility deadlines, retries,
and failed-job tables. Handle `SQLITE_BUSY` with bounded retry/backoff; never
hold a write transaction while computing, uploading, or contacting a provider.

[SQLite allows only one simultaneous writer](https://sqlite.org/lang_transaction.html),
and [WAL permits concurrent readers](https://sqlite.org/wal.html). Keep the
WAL/checkpoint policy bounded and load-test write contention. Files live on
the same host; a shared network-mounted SQLite database is not a scaling
mechanism. Queue notifications are optional accelerators; committed rows are
the source of truth. Store length-16 IDs and wide counters as canonical decimal
text, with exact application arithmetic and revision checks, rather than
SQLite's signed 64-bit INTEGER or floating-point coercion.

Use the same checkpoint schemas and logical transitions across local and AWS
workers, with host-specific execution slice and polling settings. Isolate
native CPU evaluation from the HTTP event loop, and preserve accepted work
through process crashes and restart. PostgreSQL is a possible future adapter,
not a default dependency or operating expense.

Guest solving, CPU/GPU fallback, time/count limits, result ingestion, trusted
verification, audits, and history must work locally without external services.
Bundle the site's required UI, WGSL, WASM, and other assets locally; no runtime
CDN, hosted database, cloud queue, or remote telemetry dependency may block it.
Real Google/GitHub login still needs their credentials and connectivity; allow
explicitly configured localhost callbacks. Provide a development-only identity
fixture to test login/history linking offline, unmistakably disabled in public
deployment. Do not silently substitute fake sign-in for a real provider.

Bind the local profile to loopback by default. Test browser GPU operation on
the chosen localhost origin; public or LAN hosting must use a suitable secure
origin and configured callbacks. A home computer's availability and uplink
are deployment constraints, not reasons to remove the complete local mode.
The 5,000-session launch target requires benchmarking the selected public
deployment; it is not a claim that every laptop can serve that load.

Provide versioned export/import of canonical campaign, interval, receipt,
credit, and checkpoint records plus referenced object manifests, so a local
campaign can be migrated to AWS and back. Quiesce allocation, drain or expire
leases, and fence the old deployment epoch before import. Preserve exact IDs,
acknowledged coverage, assurance states, and evaluator revisions; rotate
host-specific session secrets and require reauthentication. Never run two
independent authoritative stores for the same campaign epoch or silently
combine their progress. A remote worker attached to an existing AWS campaign
uses that campaign's queues/state rather than importing a competing database.

Use one contract-test suite for both adapter sets: duplicate delivery, atomic
outbox publication, expired generations, accepted receipts, quota limits,
checkpoint recovery, and account linking. Before release, run the same fixed
campaign through local and AWS deployments and compare canonical outcomes,
coverage, ties, and contribution accounting. No production claim may depend
only on an AWS emulator passing tests.

## Relationship to the existing repository

The current [Metal solver](../c-impl/src/metal_search.mm) accepts a complete
program length or a single program. It generates batches locally, detects
halts and cycles on the GPU, and completes unresolved programs using the C++
evaluator. It does not expose a range-based browser protocol. Its host code
uses Metal/Foundation APIs and shared buffers, so it cannot simply be placed
in a web page.

The [C++ core](../c-impl/src/machine.cpp) supplies the CPU semantics and exact
aggregate evaluator. Its current aggregate loop can run until termination;
it needs a resumable, instruction-budgeted interface for browser cancellation.

This proposal specializes [014, distributed search coordination](014-distributed-search-coordinator.md)
for anonymous and signed-in browser volunteers. Keep its canonical candidate
identity, durable leases, idempotence, and distinction between solution
validation and exhaustive verification. Replace manual client enrollment with
automatic guest-session admission. Browser assignments and cancellation are
shorter than 014's suggested three-minute native-client assignments.

[011](011-cli-search-range-checkpoints.md) is a proposal for Haskell range
execution, not an existing C++ or Metal range API. Reuse its coverage concepts,
not an assumption that a browser-ready implementation already exists.

## Visitor experience

The landing page explains the search in plain language, shows the best known
program and campaign progress, and presents **Solve** alongside an optional
**Sign in** action. Explain before starting that solving uses local computing
power and may increase battery use, heat, and fan activity. No extension,
terminal command, application installation, or account is required.

The Solve panel contains:

| Control | Initial behavior |
| --- | --- |
| Stop condition | **After 100 candidates** by default; other modes below |
| Compute method | **Automatic**, **GPU**, or **CPU** |
| Intensity | **Low**, **Balanced**, or **High**, default Balanced |
| Program length | **Campaign default**, with an advanced selector for server-enabled lengths 1–16 |
| Run while tab is hidden | Off by default; explanatory opt-in |

Clicking Solve confirms the displayed settings and starts a run. Capability
checks and calibration execute only after that click and count toward time
limits. Calibration uses known fixtures rather than unassigned campaign work;
it cannot quietly search extra IDs beyond a candidate allowance. Show
preparation separately from actual candidate progress. The site
must keep Solve available in CPU mode when WebGPU is missing, blocked, or
fails its self-test. If WebAssembly itself is unavailable, explain the
unsupported browser rather than claiming that work is running.

During a run, show the selected backend, stop target, elapsed time, acknowledged
candidate contribution, locally pending submissions, throughput, and an
estimated completion time when meaningful. Also provide prominent **Pause**
and **Stop** controls. Use messages such as “Using CPU: this computer can still
contribute; assignments are adjusted to its speed.” Do not promise a universal
one-minute GPU versus twenty-minute CPU ratio.

Pause retains the run's identity and candidate allowance; Resume requires a
click. Stop ends the run and requires a new Solve action to begin another.
Offer **Stop after current completed unit** as an optional graceful action,
but ordinary Stop must not wait for a whole assignment or a long candidate.
Logout stops the current run; returning to guest mode requires a fresh Solve.

### Stop conditions and their exact meaning

Only one primary mode is selected per run. An optional advanced time ceiling
may be combined with a candidate limit; the first limit reached wins.

| Mode | Example | Contract |
| --- | --- | --- |
| Candidate limit | “Give me 100 candidates, then stop” | Reserve at most 100 distinct candidate IDs for this run; finish after those IDs have terminal or certified search outcomes. Never round up to a full GPU batch. |
| Duration | “Run for 2 hours” | Establish an end time two elapsed hours after Solve, including preparation, pauses, and hidden time. Stop when reached; do not promise two hours of active compute. |
| Deadline | “Until 6 am tomorrow” | Resolve an explicit local date, time, and timezone to a UTC instant before starting, then stop at that instant. |
| Manual | “Until I stop” | Continue requesting work while the page is eligible to run, until Pause, Stop, disconnect policy, or page closure intervenes. |

Use a strictly positive integer for a candidate allowance, exact integer
validation, and a decimal-string representation on the wire. Reject zero,
negative, fractional, overflowing values and allowances larger than the full
campaign domain with a clear message. Reject nonpositive durations and past
deadlines. Manual mode has no invented distant deadline.

For example, on 5 December 2026 in Australia/Sydney, “6 am tomorrow” means
**6 December 2026, 06:00 AEDT**, or **5 December 2026, 19:00 UTC**. Display the
full date and timezone before Solve. A later timezone change does not silently
move the selected instant. Reject nonexistent daylight-saving local times;
for an ambiguous repeated time, require selection of the displayed UTC offset.
Provide explicit date/time fields rather than depending on free-text parsing.

Enforce time limits in the evaluator worker as well as the UI. Use a monotonic
clock for elapsed durations while running and a persisted UTC expiry for
recovery; stop on either expiry, conservatively. Check wall-clock deadlines
before every dispatch, when visibility changes, and before resuming. The
coordinator must reject new work requests after the recorded run expiry.
For duration mode, the server records an authoritative expiry from its own
clock; reconcile this with the client's local limit conservatively so clock
skew cannot extend a run. A disconnected client retains its existing limit.
Changing a deadline or extending a run requires an explicit action; no silent
renewal. If the computer sleeps past the deadline, no new computation starts
when it wakes.

Already-submitted GPU commands cannot be assumed instantly cancellable. Submit
short instruction-bounded dispatches, check the remaining time before each,
and stop enqueueing when the deadline arrives. Target GPU dispatches below
100 ms and normal stop response below one second on tested devices; report
the measured behavior rather than promising a hard real-time browser guarantee.
If a device repeatedly exceeds the dispatch target, shrink its workload or
offer CPU mode. Never keep computing just to finish an assignment after the
visitor's time limit.

### Candidate accounting

A candidate is `(declared program length, candidate ID)`. The run allowance
counts distinct logical candidate IDs assessed for primary search work. A
certified filter or generalized family may assess many IDs with fewer actual
simulations; show **Candidates assessed**, **Programs simulated**, and
**Candidates ruled out** separately. Retries, calibration, and audits do not
inflate global coverage or a visitor's requested primary-work allowance.

For a 100-candidate run, reserve an exact interval of 100 available IDs, split
into smaller units if needed. Any generalized family is clipped at the unit
and run boundaries: certifying a family of 4,096 IDs must not assess 4,096
when only 100 were requested. An unresolved candidate has no completed search
outcome and cannot be counted as solved. A run with 99 completed candidates
and one unusually long candidate may need much longer to finish; the visitor
can still stop immediately. An optional time ceiling stops at the ceiling
with an honest partial result.

An unresolved ID retains its reservation while its candidate-limited run is
active. Do not replace it with another ID and accidentally exceed the
allowance. If the campaign has fewer unassigned IDs remaining than requested,
offer the smaller exact amount before starting; do not pad the run with audits
or duplicate work. If only leased work remains, show a waiting state.

## Guests, accounts, and contribution history

Anonymous visitors receive a server-created guest identity and a restricted,
expiring session cookie automatically. They are anonymous contributors in the
product sense, not unauthenticated writers to the database. Creating a guest
session never triggers computation.

Guests can use all stop modes, select CPU or GPU execution, pause and stop,
and see current-run contributions. Retain guest history in that browser when
storage and cookies permit. Explain that private browsing, cleared site data,
or switching computers may lose access to unclaimed history. Losing that
identity must not remove already accepted campaign work.

Accounts add cross-device contribution history and saved preferences; they do
not unlock faster computation or exclusive campaigns. Google and GitHub are
the accepted login providers (Q1 option A). On successful login, transactionally attach the authenticated
current guest identity's accepted work to the account, at most once. Never
claim history using a guessed guest ID supplied by the browser. Keep the run
ID, allowance, expiry, and task ownership stable during this transition.
Link the guest identity to its account in a bounded transaction; do not rewrite
every historical contribution inside a login request.

Display names and any public contributor listing are opt-in. Persist only
the account/provider identifiers and contribution data needed for the service;
do not require public disclosure of email or precise hardware identifiers.
Account deletion removes personal attribution while retaining anonymized
campaign evidence and deduplicated coverage.

The required public leaderboard is readable without login. Signed-in accounts
can opt in with a public alias, see lifetime and last-30-days rankings, and
view search and validation credit separately. Show unique campaign coverage
separately from execution credit: an intentional replica is useful validation
work, but does not discover a second copy of the same search interval. Use
bounded, periodically refreshed leaderboard snapshots rather than sorting all
history per page view or updating a global ranking on every submission.

Guests retain useful work and can claim its credit through the existing login
flow. Persistent account Reliability and leaderboard attribution require
login; a guest remains fully cross-checked under the proposed adaptive policy.
Do not infer reliability from linked, previously unchecked guest history.
Requiring every participant to log in would change accepted Q1 and remains a
separate decision. Multiple accounts still do not prove independent people.

Award Credits from an idempotent server-side ledger after winner replay and
the assigned assurance policy succeed. Use versioned, server-assigned work
weights fixed before assignment and calibrated against reference benchmarks;
account for task difficulty and pruning rather than awarding points for task
count, claimed wall time, hardware, or a self-reported score. Splitting a job
must not multiply its credit. Pending uploads/checks earn pending credit only.
An unreplicated result accepted under Q2 D may earn policy-accepted credit,
clearly distinguished from independently checked work; it cannot itself
increase Reliability. Record later corrections as ledger adjustments, preserve
their evidence, and requeue disputed coverage. Retry, account linking, and
duplicate delivery must never mint extra credit. Keep emails, provider IDs,
IP addresses, and worker identifiers off public leaderboard responses.

Use one active run per browser profile by default. Coordinate tabs locally
when supported and enforce active run/lease limits on the server. A second
tab offers to view or explicitly take over the run; it must not silently
double resource use or bypass a 100-candidate allowance. Different signed-in
devices may contribute simultaneously, each with its own visible run limits.

## Browser execution design

The following diagram is the AWS profile. The local runtime implements the
same logical stages using the adapter mapping above.

```mermaid
flowchart TD
    CDN[S3 and CloudFront website] --> Browser[Browser WebGPU or WASM worker]
    Browser <-->|Short HTTPS requests| Gateway[API Gateway]
    Gateway --> API[Session, run, lease and result Lambdas]
    API <--> DB[(DynamoDB authoritative state)]
    API --> Ready[Ready range SQS queue]
    DB --> Stream[DynamoDB Streams]
    Stream --> Relay[Outbox relay Lambda]
    Relay --> AllocQ[Allocation SQS queue]
    AllocQ --> Alloc[Allocator Lambda]
    Alloc --> DB
    Relay --> Ready
    Relay --> ResultQ[Result SQS queue]
    ResultQ --> Ingest[Ingest Lambda]
    Ingest --> DB
    Relay --> VerifyQ[Winner verification SQS queue]
    Relay --> AuditQ[Audit SQS queue]
    VerifyQ --> Verify[Verification Lambda]
    AuditQ --> Audit[Audit Lambda]
    Verify --> DB
    Audit --> DB
    Verify --> Objects[(S3 manifests and checkpoints)]
    Audit --> Objects
    Relay --> AggregateQ[Aggregation SQS queue]
    AggregateQ --> Aggregate[Aggregation Lambda]
    Aggregate --> DB
    Schedule[EventBridge Scheduler] --> Repair[Recovery and dispatch Lambda]
    Repair --> DB
```

Use a TypeScript browser application built with Vite, with a thin accessible
UI and evaluation off the main thread. Use WebGPU from a worker where the
browser supports it; if that path fails, use the CPU worker rather than move
long evaluation onto the UI thread. Feature-detect usable adapters, required
limits, and actual shader execution, not merely the presence of `navigator.gpu`.

Implement shared TypeScript application handlers for the API, allocator,
outbox relay, ingestion, aggregation, and recovery. Invoke them from local
processes and from Lambda functions using a supported Lambda Node.js runtime.
Run the canonical resumable C++ evaluator in local CPU worker processes and
CPU verification/audit Lambdas, using a small wrapper or Lambda custom runtime.
Compile and test for each deployment architecture. These server workers
require no GPU; a later GPU-backed audit worker needs its own parity evidence.

Serve versioned UI, WGSL, and WASM assets from a private S3 origin through
CloudFront. Route `/api/*` to API Gateway without caching authenticated
responses. Keep login callbacks and session handling in Lambda, using a
maintained authentication implementation with the accepted Google and GitHub
providers (Q1 option A).
The browser receives scoped session credentials, not AWS queue/database
credentials. Use infrastructure as code for all services, IAM roles, queues,
alarms, and concurrency settings.

Suggested additions are `web/` for the site/browser workers, `coordinator/core/`
for shared policy and state transitions, `coordinator/adapters/local/` and
`coordinator/adapters/aws/` for host bindings, `infra/` for AWS and local Compose
configuration, and a small browser-target interface in `c-impl/`.
The native CLI and Metal executable remain semantic references and local
tools. Build the WebAssembly core without CLI11, Objective-C++, or Apple
framework dependencies.

### GPU evaluator

Port the interpreter, complete-state cycle comparison, and supported static
filters from Metal to WGSL. Keep each candidate's memory packed into two
`u32` words, with explicit nibble reads and writes across the word boundary.
Use matching two-word representations for candidate IDs and other wide GPU
fields. WGSL lacks a concrete native 64-bit integer type; arithmetic must
preserve carries, shifts, and equality exactly. Never cast IDs to floating
point. On the host use JavaScript `BigInt`; serialize exact quantities as
decimal strings, including the length-16 exclusive endpoint `2^64`.

Start with direct candidate evaluation plus individually validated static
filters. Add the existing access-based generalization only after direct GPU
and CPU results agree, with exact clipping to assigned intervals and verified
family accounting. Do not rely on Metal's shared-buffer behavior for browser
readback. Reduce counters and best candidates on the GPU and return bounded
summaries and unresolved IDs rather than transferring every ordinary result.
Represent a large tied winner set as bounded pages or validated interval
records, with its exact count; never truncate ties silently.

A GPU instruction budget is a scheduling limit, not evidence of a cycle.
Candidates exceeding it move to resumable CPU completion. Preserve their
identity and label them unresolved until exact halt/cycle classification
succeeds. A correct but slow GPU is not forced into a large native-sized batch;
calibrate dispatch dimensions to its actual limits and remaining allowance.

### CPU evaluator and devices without GPU access

Compile the C++ state transition and exact cycle detector to WebAssembly using
Emscripten. Run initially in one ordinary Web Worker; neither WebGPU nor
SharedArrayBuffer is required for CPU participation. Use independent worker
instances if later adding parallel CPU execution. Do not make pthreads or
cross-origin isolation a prerequisite for the baseline CPU path.

Add a resumable evaluation interface conceptually equivalent to
`advance(state, instruction_budget) -> halted | cycled | pending | error`.
The state includes current machine memory/registers/PC, output/step counters,
cycle-detector checkpoints and distances, and any overflow/access-tracking
state required by the selected evaluator. A pending result must resume the
same computation, not repeatedly restart from the beginning. Preserve existing
overflow/error semantics; an error blocks exact completion and is never
silently converted into a cycle or a low score.

Execute bounded slices, yield between them, and check the run limit. Persist
versioned local checkpoints when possible. If cooperative cancellation fails,
terminate the worker and leave unfinished work unacknowledged for reassignment.
Uploaded checkpoints are untrusted hints, never proof of completed work.

Automatic mode falls back to CPU if adapter creation, shader validation,
readback, or device recovery fails. Keep the original run's remaining
candidate allowance and end time; do not silently restart its budget. Reissue
the last unacknowledged unit if its GPU result is uncertain. GPU-only selection
shows a failure and offers an explicit switch to CPU.

Slower devices receive smaller assignments based on measured throughput.
If the same 100 candidates take one minute on one GPU and twenty minutes on
one CPU, both contributions are valid; a CPU visitor can instead choose a
smaller count or a one-minute duration. Backend speed is measured, not assumed.
The coordinator must not send CPU-only volunteers deliberately easier or
semantically different versions of the problem.

### Load, visibility, and connection behavior

Low/Balanced/High tune instruction slices, dispatch sizes, delays, and allowed
CPU workers. They are responsiveness preferences, not promises of an exact
GPU utilization percentage. Default CPU mode uses one worker; higher
parallelism requires an explicit intensity choice and calibration.

Pause dispatch by default when the page becomes hidden. A visitor can opt into
continuing while hidden, but the page explains that the browser may throttle
or suspend it. Time limits continue to expire while hidden or paused. The
browser cannot guarantee work after closing the page, sleeping the computer,
or losing the GPU device. Do not use service workers as a promise of
unattended persistent GPU computation, and do not evade browser throttling.

On network loss, finish at most the current leased unit within its existing
run limits and bounded local upload queue, then wait. Stop before the lease
expires if it cannot be renewed. Store completed submissions locally when
possible, and retry them on reconnection. Do not compute unlimited speculative
work offline. If the page is reopened, it may upload stored results, but must
not resume computation without a new explicit Resume or Solve action.

## Queue architecture on AWS Lambda

This section specifies the AWS adapters. Local adapters must preserve its
logical state transitions, delivery semantics, and recovery guarantees without
requiring these AWS services. Implementation names below describe hosts, not
separate versions of the search algorithm.

### Functions, queues, and responsibilities

Use SQS Standard queues and idempotent state transitions; global ordering is
unnecessary. A single FIFO message group for a campaign would serialize its
throughput. Each processing queue has a dead-letter queue, an age alarm, and
a durable job record that survives message loss, retention expiry, or redrive.

| Queue | Producer and consumer | Message and responsibility |
| --- | --- | --- |
| `allocation` | Outbox relay → allocator Lambda | Campaign/shard/refill request; allocate coarse ranges lazily and prepare bounded ready work. |
| `ready-ranges` | Outbox relay → lease API Lambda using bounded `ReceiveMessage` | Ready-range ID and revision; the API transactionally assigns or splits it for one run. This queue has no competing Lambda event-source consumer. |
| `results` | Outbox relay → ingestion Lambda | Submission ID and immutable manifest reference; validate accounting and commit reported coverage/credit. |
| `winner-verification` | Outbox relay → verification Lambda | Candidate/job ID, expected score and evaluator revision; independently replay a claimed winner. |
| `audits` | Outbox relay → audit Lambda | Accepted interval/job ID and evaluator revision; independently recompute the selected complete interval. |
| `aggregation` | Outbox relay → aggregation Lambda | Accepted ledger event ID; update deduplicated progress shards and publish snapshots. |

These queues separate interactive responsiveness from expensive trusted CPU
work. Reserve independent concurrency for API, ingestion, winner verification,
and audits. Audits must not consume every execution slot needed to lease work,
acknowledge results, or stop a session. Process queue messages in bounded
batches; use batch size one for CPU evaluation initially and tune lightweight
ingestion/aggregation batches after load tests.

### Lazy allocation and browser leases

Partition each campaign's ID domain into a modest number of coarse, disjoint
shards, initially up to 256 (fewer for short lengths). Store a next-unallocated
cursor per shard and issue bounded ranges only when ready inventory is low.
Claim cursor advancement and persist the new range with conditional
`TransactWriteItems`; record an allocation event in the same transaction.
Never generate one SQS message or DynamoDB item for every possible candidate.

The allocator creates durable `READY` interval records and outbox events for
`ready-ranges`. On a lease request, the API Lambda receives a bounded number
of notifications without holding an HTTP request in a long poll. It attempts
a conditional transaction that checks the run is active/unexpired, the range
is still ready, and the run has enough unassigned allowance. The transaction
claims the selected portion, records its lease/generation, reserves its
distinct IDs against the run, and writes any remainder as a separate ready
interval with a new outbox notification. Interval splitting preserves the
parent partition exactly; conditional revisions prevent overlapping claims.

Delete the queue notification only after the transaction succeeds or confirms
it is stale. A delivery retry cannot assign a range twice. If no usable range
is immediately available, return a short retry delay and request an idempotent
refill; the browser waits without performing unassigned work. Deduplicate
refill requests per campaign/shard so an empty queue does not create a storm.

Each lease HTTP request carries a persistent request ID. Store the chosen
assignment with that ID in the allocation transaction. If the response is
lost, retrying the same request returns the existing lease instead of
consuming another 100 candidates. Bound run reservations and clip them to
candidate/time limits; a 100-candidate run never receives extra primary work
merely to keep the GPU busy.

The browser's task lease is an application record in DynamoDB, initially
120 seconds and renewable within the run's expiry. It is not an
SQS receipt handle or visibility timeout. Short queue processing and a
visitor's potentially hours-long participation are independent lifecycles.
Claimed ranges remain recoverable even if their queue notifications are gone.

### Durable result submission and queue publication

The result API validates ownership, basic size/shape, and the lease generation,
then durably records an immutable submission receipt and an outbox event in
one DynamoDB transaction. For each submitted unit, the transaction checks the
current lease and transitions it to `SUBMITTED`, freezing that generation
against normal browser-lease reclamation while ingestion is pending. Small
manifests may be stored in the receipt; larger winner/tie manifests use scoped
presigned S3 uploads, with size limits,
object version IDs, and content hashes checked before the receipt is created.
SQS messages contain references, not unbounded arrays or checkpoint blobs.
Allow at most ten completion units per submission, with a bounded small
manifest and S3 references for larger content, keeping the receipt transaction
comfortably within DynamoDB limits. Split larger submissions before upload.

Return **202 Received** once that receipt is durable. This means the server
has the upload, not that its coverage or winners are accepted. The client can
release its upload copy after that acknowledgment but displays **Pending
validation** until ingestion finishes. Expose a run status endpoint for
batched polling of all submitted units; do not poll separately for each ID.
Lost API responses are reconciled by stable submission ID and content hash.

Use a transactional outbox rather than an unsafe “write DynamoDB, then send
SQS” sequence. A DynamoDB Streams-triggered relay Lambda publishes each outbox
record to the appropriate queue and marks it dispatched. A crash after send
but before marking dispatched can publish twice, which consumers handle
idempotently. A crash before send leaves the durable event pending. Filter
the stream to relevant outbox changes to avoid relay loops. This follows
[AWS's transactional outbox pattern](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html).

Streams are an acceleration mechanism, not the only recovery path. Keep a
sharded pending-outbox index and have the scheduled recovery Lambda reissue
undispatched events. This closes the gap if an outage exceeds stream
retention. Queue retention does not define whether a job exists: stale
`QUEUED` job records are periodically re-notified if no worker owns them.

Ingestion checks the immutable manifest against the assignment, atomically
transitions each completion unit from its receipt's `SUBMITTED` generation to
`REPORTED`, and inserts its coverage and credit ledger event once. The same
transaction writes a bounded set of verification-plan and aggregation outbox
records. For large tie manifests, expand paginated verification jobs in
separate idempotent steps; do not exceed transaction action/item limits or
wait for every winner inside the ingestion request. Public best-program
publication waits for independent replay. A structurally accepted report and
a verified winner are distinct states.
Ingestion failure leaves the durable receipt pending for job recovery;
rejection releases or quarantines its units explicitly. Receipt creation
cannot freeze an interval forever without a corresponding recoverable job.

### Verification and audit continuation

Set CPU worker Lambda timeouts to **60 seconds** initially. Allocate about
**45 seconds to compute**, then checkpoint well before the timeout, leaving
time for S3/DynamoDB persistence. A job may span arbitrarily many invocations;
no single invocation must complete a long program or a full audit interval.
Lambda has a [finite invocation timeout](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html)
even if its service limit changes.

A worker conditionally acquires a job execution lease with a generation and
checkpoint revision. It resumes only a checkpoint produced by a trusted
worker, or starts from the canonical initial state. Verification checks the
claim independently rather than trusting a volunteer's execution checkpoint.
An audit checkpoint includes the interval cursor, unresolved IDs, exact
interpreter/cycle-detector state, partial counters, and tie manifest position.

Persist small state in DynamoDB or larger immutable checkpoints in S3, then
conditionally commit the new checkpoint pointer and job revision. An S3
object written before a failed transaction is an unreferenced object eligible
for lifecycle cleanup, not the accepted checkpoint. A stale worker cannot
overwrite a newer checkpoint or mark a newer generation complete.

When a slice ends normally, set the job to `PENDING_CONTINUATION` with a
`ready_at` time and acknowledge the current SQS message. A minute-scheduled
dispatch Lambda queries due continuation jobs in bounded pages and creates
the next outbox event transactionally. This deliberately trades up to about
a minute of continuation latency for durable scheduling and avoids a chain
of direct self-invocations or one invocation waiting for another. Budget
computation using actual service time; waiting in a queue consumes no worker
execution time. Detect and alarm on unexpected Lambda recursive-invocation
protection rather than disabling it to hide an orchestration problem.

An unexpected crash/timeout leaves the previous committed checkpoint intact.
The message or recovery scan retries the job after its execution lease expires.
Infrastructure retries are distinct from successful compute continuations:
an exceptionally long but healthy job must not be sent to a dead-letter queue
merely for requiring many slices. Rotate fairly among long jobs and retain
them as pending if the configured compute budget is exhausted. Neither a
Lambda timeout nor an audit backlog changes a candidate into a cycle.

### Queue delivery, expiry, and repair

SQS/Lambda delivery is [at least once](https://docs.aws.amazon.com/lambda/latest/dg/with-sqs.html).
Enable partial batch responses
(`ReportBatchItemFailures`) for queue consumers, and make every successful
state transition conditional on job/event identity and revision. Keep durable
deduplication records for the lifetime of relevant campaign evidence; the
DynamoDB transaction client token's [10-minute idempotency window](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html)
is insufficient for a visitor returning days later.

Set each source queue visibility timeout to at least six times its consumer
function timeout plus any batching window, following
[AWS guidance](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-configure.html). For a
60-second worker and zero batch window, start with at least 360 seconds.
Use a redrive threshold of at least five failed receives, alarm on dead-letter
messages, and retain failed jobs for operator-controlled repair/redrive.
Acknowledging or deleting a poison message never marks its search work solved.

EventBridge Scheduler invokes recovery/dispatch Lambda once per minute. Query
time-bucketed, sharded indexes for expired browser leases, abandoned worker
leases, pending ingestion receipts, stale ready-range notifications, pending
outbox events, and due continuation jobs. Condition the actual
transition against current authoritative state; an eventually consistent
index may be stale. Page and fan out repair work so a sweep never requires
one unbounded scan or an indefinitely running function.

Expired browser leases return only their unfinished interval fragments to
ready inventory. An API claim also rejects expired state immediately; recovery
need not run exactly when a deadline passes. DynamoDB TTL is storage cleanup
only, never the mechanism enforcing Stop, a lease expiry, or a 6 am deadline:
[TTL deletion can occur days after expiry](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/TTL.html).
Preserve campaign state through queue retention and delayed cleanup.

### Capacity for 5,000 simultaneous sessions

Size by requests and CPU service time rather than mapping one visitor to one
Lambda execution. Under an illustrative steady workload:

| Operation | Browser cadence | Approximate request rate |
| --- | --- | ---: |
| Result manifest submission | Once per 5 seconds | 1,000/s |
| Next reservation | Once per 30 seconds | 167/s |
| Heartbeat | Once per 60 seconds for active outstanding leases | 84/s |
| Private run status | Once per 30 seconds, with jitter | 167/s |
| Total before login, uploads, retries, and bursts | | About 1,420/s |

Completion units remain roughly 1–5 seconds, while one reservation can contain
about 30 seconds of bounded work. Batch their submission into one manifest
every five seconds; candidate limits and imminent time limits can make both
smaller. If reservations shrink to five seconds, lease requests rise to about
1,000/s and total API load approaches 2,250/s. S3 multipart/pages and very large
tie manifests add requests not included in these illustrative rates.

Load-test **5,000 API requests/second sustained** and a **10,000/s short burst**
as initial design acceptance targets, alongside a synchronized 5,000-visitor
arrival and at least a one-hour run with mixed CPU/GPU visitors. Apply jitter
and `Retry-After` so polling and cold-start recovery do not synchronize clients.
Serve shared public progress from cached snapshots through CloudFront instead
of having every visitor poll a live campaign aggregation Lambda.

For each handler, estimate required concurrent executions as request rate
times measured mean invocation duration, add measured burst headroom, and
also check Lambda invocation-rate limits independently. For example, 2,250/s
at 100 ms averages 225 concurrent API invocations; this is sizing arithmetic,
not a latency promise. Check the chosen Region's API Gateway, Lambda, SQS,
DynamoDB, and login-provider quotas and obtain increases before launch.

For expensive workers, required concurrency is job arrival rate times mean
total CPU service time across slices. Measure winner replay and full-interval
audit costs independently; a fast ingestion API says nothing about the audit
capacity needed. Q2's selectable assurance policies and Q4's 5% example make this an
explicit release measurement. Account-wide concurrency is shared, so reserve
API/ingestion capacity and set queue event-source maximum concurrency below
the corresponding worker reservations, using
[SQS event-source concurrency controls](https://docs.aws.amazon.com/lambda/latest/dg/services-sqs-scaling.html).
If several queues share one function,
their combined limits must fit that reservation.

Use sharded per-campaign cursors, outbox indexes, coverage ledgers, and
aggregation counters. Do not update one global campaign or leaderboard item
for each completion unit. Read materialized snapshots for the UI and use the
authoritative partition/interval ledger to establish completeness. Measure
DynamoDB transaction conflicts, consumed capacity, hot partitions, stream
lag, SQS oldest-message age, submission acknowledgment latency, continuation
backlog, throttles, and dead-letter volume in the full-scale load test.

Apply the selected Q4 policy when queue age or backlog exceeds its configured
threshold. API and Stop remain responsive; slow or defer new leases with a
visible waiting state. Budget alarms notify operators but are not a hard
instantaneous spending cap. Concurrency limits, admission/rate limits, bounded
payloads, and queue backpressure provide the enforceable controls. Estimate
regional Lambda GB-seconds/requests, API requests, SQS operations, DynamoDB
transactions/storage, S3/CloudFront traffic, and logs before approving spend.

## Coordinator, coverage, and interruption recovery

Use the canonical lexicographic nibble ID mapping from 014. Maintain durable
campaigns for declared lengths 1–16, with length 16 as the initial recruitment
campaign default and shorter lengths available for validation and other
administrator-enabled campaigns. Never merge candidate identities across
declared lengths. The administrator chooses enabled campaigns; the browser
can request only those campaigns.

Keep three separate scheduling concepts:

- **Run:** A visitor's chosen candidate allowance, deadline, backend, and
  explicit participation state.
- **Reservation:** The distinct IDs assigned to that run, clipped to its
  remaining allowance and a server-enforced maximum outstanding amount.
- **Completion unit:** A small interval within the reservation whose complete
  result can be acknowledged independently and idempotently.

Target completion units of roughly 1–5 seconds after calibration, subject to
variable candidate cost. These network units contain many sub-100-ms GPU
dispatches or bounded CPU slices. Bound in-flight units and unresolved
candidate states so exceptional programs cannot exhaust browser memory.
A long-running ID can be isolated into its own exact-completion task while
other intervals finish; keep its hole explicitly unresolved. Candidate-limited
runs retain that ID within their original allowance until they stop or finish.

Allocate reservations, advance cursors, and record leases transactionally.
Every task carries the campaign, length, interval, evaluator revision, run ID,
lease generation/token, and expiry. Reclaim expired unfinished intervals
without reallocating acknowledged coverage. Heartbeats report liveness and
may renew a task lease, but never extend the visitor's run expiry.

Each independently acknowledged unit must fully account for its interval:
terminal halts, exact cycles, or certified search pruning. Merely visiting an
ID or exhausting an instruction budget does not complete it. Persist pending
IDs separately; a reservation is complete only when all its units/holes are
resolved. Never count a whole reservation because a completed prefix arrived.

Results use stable submission IDs and content hashes. Accept a matching retry
idempotently; reject a conflicting retry and preserve evidence. A late result
from an expired generation cannot overwrite an accepted replacement result.
An atomic state transaction (DynamoDB on AWS, SQLite locally) records a completion unit's reported coverage,
result summary, contribution credit ledger event, and downstream outbox events.
Verification later publishes independently checked best programs; aggregation
materializes progress independently. Overlapping or duplicate intervals never
increase global coverage twice. Login history linking does not re-credit the
same work.

Closing a page does not rely on a final network message: acknowledged work
already lives on the server, while lease expiry recovers unfinished work.
`pagehide` or a best-effort release request may accelerate recovery but is not
required for correctness. On Stop, immediately stop new dispatches and release
unfinished units; uploading already completed results may continue visibly.

## API and persistent records

Use HTTPS JSON with decimal strings for exact counters, IDs, scores, and
endpoints. Reject out-of-domain values and intervals before allocation or
result acceptance. Keep the machine-semantics revision, evaluator build ID,
shader/WASM hashes, and protocol version with each lease and result. Never
mix contributions from incompatible evaluator revisions.

Illustrative endpoints:

| Endpoint | Responsibility |
| --- | --- |
| `POST /api/guest-session` | Admit a guest with a restricted session; no automatic solving |
| `POST /api/runs` | Record explicit Solve settings and absolute expiry/allowance |
| `POST /api/runs/:id/lease` | Allocate bounded work within this run's remaining limits |
| `POST /api/tasks/:id/heartbeat` | Renew eligible work and report liveness |
| `POST /api/runs/:id/results` | Durably receive up to ten units in a manifest and return 202; queue ingestion/verification separately |
| `POST /api/runs/:id/pause` | Stop allocation and record pause; client also stops locally |
| `POST /api/runs/:id/resume` | Explicitly resume an unexpired run without resetting limits |
| `POST /api/runs/:id/stop` | End allocation and release unfinished reservations |
| `GET /api/runs/:id` | Return batched receipt, accepted coverage, pending validation, and run state |
| `GET /api/campaigns/:id` | Return public best programs and separate coverage/assurance totals |
| `GET /api/me/contributions` | Return current guest or account history |

Persist campaigns, contributor identities, account links, runs, reservations,
completion units, leases, submission receipts, verified winners, audit jobs,
checkpoint pointers, outbox records, and credit ledger events through the
shared state interface. Use DynamoDB in the AWS profile and SQLite in the
local/self-hosted profile. Immutable large manifests/checkpoints use S3 or the local object
directory respectively, with hashes and immutable version references. Never
put a large tie set in one state record. The following DynamoDB constraints
apply to the AWS adapter; local SQL transactions implement the same domain
invariants with unique keys, short write transactions, and exact arithmetic.

Use exact decimal strings for IDs/endpoints on the wire and in authoritative
records; use a fixed-width sortable encoding in keys where range ordering is
needed. Use exact DynamoDB Number values for bounded counters only with
lossless SDK marshaling, or store decimal strings and update them with
versioned compare-and-swap arithmetic. Never route these values through a
JavaScript `Number`. Validate representable ranges explicitly; DynamoDB Number
precision is finite. Neither SQL signed integers nor floating-point JSON
numbers are the identifier model.

Design item keys around campaign/shard, run, completion unit, job, and outbox
identity. Model range ownership as conditional transitions of a disjoint
partition tree, not a best-effort query for overlapping intervals. GSIs find
available/due records, but conditional writes on authoritative items decide
ownership. Bound each acceptance transaction to one unit and a small set of
ledger/outbox writes; expand large manifests over several durable steps.
[DynamoDB transactions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html)
support at most 100 actions/4 MB; an individual item is limited to
[400 KB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Constraints.html).
Keep payloads well below those boundaries.

An aggregation worker atomically records its applied ledger-event marker and
updates a selected counter shard. Duplicate deliveries cannot double progress.
Per-account history is read through identity links, avoiding a bulk rewrite
when a guest signs in. UI snapshots are eventually consistent and display
their update time. Campaign completeness is derived from the durable interval
ledger at a closed allocation epoch, with no active/pending holes; it is not
inferred from a cached sum reaching `2^64`.

## Validation, trust, and public reporting

Validate session/task ownership, lease generation, version, interval bounds,
outcome accounting, duplicate IDs, and result-size limits before accepting a
report. Authentication identifies a session; it does not establish honest
evaluation. Apply session and network admission/rate limits to guests and
accounts, with shared-network users handled conservatively rather than assuming
one person per IP. Use secure HttpOnly cookies, origin/CSRF checks for writes,
and supported provider login protections. No visitor receives administrative
credentials or arbitrary executable work supplied by another visitor.

Enqueue winner replay and audit execution outside request handlers. Bound
their concurrency, instruction slices, payloads, and queue size. A claimed
winner that has not finished verification is pending, not publicly validated.
Backpressure admission and new leases when validation falls behind; never
drop an unresolved verification job and declare success. On the selected
Droplet, preserve the API through bounded worker scheduling and backpressure;
report the measured gap against Q3 instead of assuming capacity or adding
resources. On AWS, reserve separate execution concurrency for interactive
API/ingestion, winner verification, and audits.

Use the assurance policy from Q2. Label these quantities separately:

- **Reported coverage:** Distinct intervals whose worker summaries passed
  structural and accounting checks.
- **Audited coverage:** Intervals independently recomputed under the recorded
  trusted audit policy. Volunteer replica agreement is reported separately.
- **Replica-agreed coverage:** Intervals with matching normalized results
  from the required distinct contributor executions under Q2 C or D.
- **Adaptive-accepted coverage:** Single-report intervals accepted under Q2 D's
  recorded checking policy. These are not counted as replica-agreed or audited.
- **Validated best program:** A submitted halting program whose score was
  independently replayed by the canonical evaluator.
- **Unresolved work:** Candidate holes, execution errors, or pending checks
  that still prevent a completion claim.

Show “best found” until the campaign's explicit completeness and assurance
policy is satisfied. Samples and matching hashes do not establish that an
unaudited interval contains no better program. A disagreement quarantines its
report and schedules trusted recomputation; mark its coverage disputed and
remove it from the accepted coverage total until reconciled. Preserve the
original evidence, and make any credit corrections auditable.

Publish progress per declared length, backend, and evaluator revision.
Contributor history distinguishes completed primary work, audit contribution,
and locally pending uploads. The required public leaderboard uses opt-in
attribution and must not reward claimed raw speed, fabricated hardware, or
duplicated submissions.

Limit personally attributable operational logs to 30 days by default. Keep
guest/account contribution history until the owner clears or deletes it, and
retain anonymized campaign coverage and validation evidence for the campaign's
lifetime. State these defaults in the site's privacy information; do not store
access tokens, session secrets, or full provider profiles in request logs.

### Detecting omitted winners

Server replay of a returned score is a witness check: “this candidate produces
this much output.” The interval-maximum claim is stronger: “no candidate in
this entire assigned interval produces more.” An empty winner list is also a
claim requiring completeness assurance, not a free pass through validation.
There is no established cheap completeness verifier in the current project.

If Q2 option C is selected, or an interval is selected for replication under
option D, use this pipeline:

1. Create a canonical logical interval and two separate execution-instance
   records. Assign them independently, avoiding the same known contributor,
   account, or browser for both. Do not expose the first response to the
   second worker before its own submission is committed.
2. Require complete interval accounting, including unresolved work, the best
   score, exact tied-winner set/count or certified family representation, and
   a versioned canonical result manifest. Independently replay every distinct
   returned winner on the server; reuse already validated replay jobs.
3. Compare normalized claims for the same interval, evaluator revision, and
   pinned validated incumbent/pruning policy. Different GPU/CPU execution
   counters or equivalent family partitions are not automatically evidence of
   cheating. Normalization must preserve all required winners and ties; any
   permitted pruning bound must be sound and strictly below the incumbent if
   ties are to be excluded. Begin with direct evaluation until that optimized
   comparison contract is tested.
4. Mark matching reports `REPLICA_AGREED`. If one says “none” or “score 100”
   while the other returns a validated score of 200, quarantine the disputed
   interval summary and request another independent execution. The score-200
   program can still be published as a valid best-found witness; interval
   completeness remains disputed. Persistent disagreement goes to a bounded
   trusted audit queue, never an automatic false-complete result.
5. Use unpredictable, budgeted trusted spot checks and contributor reliability
   signals as additional detection mechanisms. Under fixed option C, history
   does not reduce replication. Under option D, only the versioned adaptive
   policy below may change the checking probability for future assignments;
   it must not waive checks already required for a submitted interval.
   Withhold final contribution credit until the selected agreement/checking
   policy is satisfied; distinguish contributed replica work from unique
   global coverage.

This resembles the [replication validation used by BOINC](https://boinc.berkeley.edu/boinc_a_platform_for_volunteer_computing.pdf).
Two executions normally consume approximately twice the volunteered compute
for each unique interval; disagreements and trusted checks add overhead.
Server costs remain winner replay, metadata/comparison, and bounded trusted
checks, rather than a server copy of every interval's search. Winner replay
can itself be long-running and remains subject to checkpointing and budgets.

Model execution instances separately from interval coverage in both database
adapters. Replica leases may overlap intentionally, but only a single logical
interval enters unique coverage. Their receipts and work credit have distinct
execution IDs. If replicas are offered to visitors, identify them as validation
assignments and count their candidate IDs within the visitor's existing run
allowance; never execute extra hidden work after a 100-candidate limit.

Two agreeing reports are not a proof. Anonymous sessions and Google/GitHub
accounts do not establish distinct people or machines. An attacker controlling
both assignments can return the same omission; shared evaluator bugs can also
agree. Assignment randomization, identity diversity, and reputation reduce
some risks but provide no cryptographic independence guarantee. A third
matching report has the same fundamental limitation.

### Automatic Reliability and adaptive replication

Automatically qualify established workers for reduced replication, without
equating them with an operator-designated trusted verifier. Track Reliability
per account, enrolled browser worker, backend, and evaluator revision: a
reliable CPU path does not automatically establish a reliable GPU path or new
device. Worker enrollment is continuity evidence, not hardware attestation.
Total Credits and account age alone never trigger promotion.

This follows the general approach of
[BOINC's adaptive replication](https://boinc.berkeley.edu/boinc_a_platform_for_volunteer_computing.pdf),
which tracks successful replicated work per host and application version and
reduces replication as that history grows. The following schedule is our
illustrative policy, not a statistically established safety guarantee:

| Qualifying independently checked intervals | Fraction receiving a volunteer replica | Expected volunteer executions per primary interval |
| --- | --- | --- |
| Fewer than 100 | 100% | 2.00 |
| At least 100 | 50% | 1.50 |
| At least 1,000 | 10% | 1.10 |
| At least 10,000 | 1% minimum | 1.01 |

The execution factor is `1 + replication_probability`, excluding disputes,
retries, and additional trusted audits. Counts are necessary evidence, not
sufficient promotion criteria. Require meaningful normalized checked work,
checks distributed over time and representative task difficulty, diverse
independently assigned peers, and a measured minimum of trusted random audits.
Unchecked submissions, repeated copies of one interval, tiny-task splitting,
and circular endorsements cannot build Reliability. Peers from the same known
account cannot validate each other. Do not automatically promote an entire
colluding group solely because its reports agree with each other; trusted
anchors remain necessary, and Sybil independence remains unproven.

Choose checks server-side unpredictably and reveal selection only after the
worker has durably committed its report. Do not disclose a first worker's
answer to a replica before its own commitment. Keep a random volunteer-replica
floor of at least 1% in this example, with trusted checks budgeted separately;
no account automatically reaches zero checks. Recompute eligibility from
recent evidence with aging, and require requalification after long inactivity
or worker/backend/evaluator changes. All returned winners still receive
canonical server replay regardless of Reliability.

Record the checking policy version, probability, Reliability snapshot,
selection, and subsequent evidence for every execution. Bound outstanding
unreplicated work per account and worker using server-weighted work units;
when that risk allowance is exhausted, require an independent check before
issuing more single-copy work. Apply campaign-wide limits as well. Select
these allowances from measured audit capacity and tolerable exposure, not a
promise that one percent is safe. If required checks cannot run within the
Droplet's budget, apply backpressure rather than skipping them.

A discrepancy first quarantines work and schedules reconciliation; it does
not automatically identify which participant is wrong. A confirmed incorrect
report immediately restores full cross-checking for the affected worker and
places related account work under review. Pause reduced-check assignments,
hold disputed credit, and prioritize review/reassignment of its unchecked
intervals. Preserve the evidence and allow an evaluator bug to be distinguished
from deliberate cheating. Lifetime Credits need not disappear for an honest
device failure; incorrect or unsupported credited work is corrected explicitly.

This is a cost/assurance tradeoff, especially for rare record winners. Someone
can compute honestly for months and then omit one exceptional result. At a 1%
random checking rate that particular false report can escape that check with
99% probability. Reputation and risk allowances reduce exposure, not eliminate
it. Never label adaptive-accepted coverage as exhaustively verified; final
claims still require the separately chosen completeness assurance policy.

Random spot checks are useful detection, not assurance for a particular rare
winner. A single fabricated interval checked with probability 5% escapes that
check with probability 95%. Candidate-level sampling is weaker if the attacker
alters only one candidate in a huge interval. Hashes or Merkle roots can bind
a client to a report and support later challenges; they do not prove that the
committed computations were correct. Challenge selection must be unpredictable
after commitment, but that alone does not solve rare omissions.

For stronger assurance without repeating every candidate, investigate the
project's [certified suffix-range proposal](015-certified-suffix-range-pruning.md).
Require a gap-free, non-overlapping partition of the assigned declared-length
interval into independently checked certificates: each proves an exact outcome
or a sufficient sound bound for all programs it represents. For example, if
execution provably never fetches, reads, or writes eight trailing nibbles,
one validated representative and a sound independence rule can cover
`16^8 = 4,294,967,296` variants. The server must check the footprint/witness
itself, not trust a client-supplied access bitmap. Cycle witnesses must cover
the complete relevant execution and repeated semantic state.

Proposal 015 is still proposed and uses a different effective-length campaign
model; reuse a proved rule and verifier, not that campaign policy. Existing
generalization does not establish that a general remote certificate verifier
already exists. Unsupported families fall back to ordinary work; a certificate
covering 99% of an interval cannot hide the remaining 1%. Benefits depend on
the actual compressible families and verification cost.

A future succinct proof system could instead attest to the complete pinned
range-search computation and its maximum, tied outputs, and coverage. Such
systems support [verifiable execution receipts](https://dev.risczero.com/api/zkvm/receipts),
but a working prover, exact statement, sound integration, and browser proving
overhead would need separate design and benchmarks. It is not a free wrapper
around the existing Metal/WGSL search. The launch recommendation is practical
replica agreement with honest assurance labels; formal completeness remains
a distinct requirement until a proof or trusted coverage actually supports it.

## Verification work and hosting cost model

### A result submission is not one invocation per simulated program

Distinguish three operations:

| Operation | Work performed | What it establishes |
| --- | --- | --- |
| Receipt and structural checks | Check identity, lease, versions, interval bounds, manifest shape, and accounting; batch many candidates/units into one upload. | A well-formed report for the assigned work, not honest exhaustive execution. |
| Winner replay | Execute each submitted local-best program/tie independently, using score counting rather than building its full output string. Batch several short replay jobs per worker slice and deduplicate already verified `(campaign, evaluator, candidate ID, claimed score)` jobs. | The returned program really halts with that score; it may not be the assignment's true maximum. |
| Full-unit audit | Recompute every candidate or independently validated generalized family in a selected assigned interval. | An independent check of that interval's maximum, ties, and coverage under the audit policy. |

There is no Lambda invocation per GPU lane, instruction, printed character,
or ordinary terminal candidate. One receipt can summarize millions of
candidates, and one queue invocation can process several receipts or replay
jobs. Long jobs continue through checkpointed slices. The storage/queue
contract must permit batching on Lambda and persistent workers alike.

Batching amortizes requests, round trips, initialization, and bookkeeping. It
does not eliminate the CPU work needed for independent replay/auditing.
Recomputing all volunteered work on the server would substantially duplicate
the search, irrespective of the hosting provider. The 5% sample below is a
cost illustration for Q2 option A, not the recommended policy or an accepted
proof of exhaustive correctness. Q2 option C instead adds roughly one extra
volunteer execution per interval plus budgeted trusted checks. Q2 D reduces
that extra volunteer work to the eligible workers' checking fraction: 10%
replication means roughly 10% extra volunteer executions, and 1% means roughly
1%, before retries, disputes, and trusted audits. This does not reduce every
server cost by the same percentage: winner replay, ingestion, and accounting
still run. Keep reported, adaptive-accepted, replica-agreed, and trusted-audited
coverage separate, and approve the actual policy and budget using measured
costs before public deployment.

### Pricing inputs and an illustrative 5,000-visitor workload

Prices checked on 5 December 2026. AWS examples use Linux/standard AWS services
in US East (N. Virginia), USD, first-tier On-Demand rates without free credits,
tax, commitments, or volume discounts. Timings are assumptions, not benchmarks.

- [Lambda pricing](https://aws.amazon.com/lambda/pricing/): x86 duration
  US$0.0000166667 per GB-second and requests US$0.20 per million. ARM has its
  own lower rate; compare measured duration and architecture compatibility
  rather than assuming identical speed.
- [HTTP API Gateway pricing](https://aws.amazon.com/api-gateway/pricing/):
  US$1 per million at the first tier, with lower later tiers. Use HTTP API
  prices, not REST API prices, for this model.
- [DynamoDB Standard On-Demand](https://aws.amazon.com/dynamodb/pricing/):
  US$0.625 per million write request units at the selected Region's rate.
  Transactional writes consume twice the units of equivalent ordinary writes;
  item size, index updates, and reads add cost.

Let `R` be report submissions/second, `m` the mean completion units/report,
`f` the fraction of units independently audited, `t` the measured mean billed
seconds/audit, and `M` the configured Lambda memory in GB:

```text
audit jobs/hour = R * m * f * 3600
audit duration cost/hour = R * m * f * 3600 * t * M * GB-second price
mean occupied audit concurrency = R * m * f * t
```

For 5,000 continuously active visitors submitting once every five seconds,
`R = 1,000`. Assume `m = 1`, `f = 0.05`, and `M = 2`. This yields 180,000
audits/hour. If each report contains five units instead, auditing 5% of units
creates five times as many audit jobs unless those units are correspondingly
smaller. Count actual recomputation service time, not just HTTP messages.

| Mean billed duration per complete audit at 2 GB | Approximate occupied concurrency | Audit duration charge/hour |
| --- | ---: | ---: |
| 10 ms | 0.5 | US$0.06 |
| 1 second | 50 | US$6 |
| 20 seconds | 1,000 | **US$120** |

The table excludes requests, checkpoints, retries, winner replay, ingestion,
and all other services. At 20 seconds, 24/7 operation for a 30-day month is
about **US$86,400 in audit duration charges alone** at those assumptions.
Auditing 100% instead of 5% would make that duration charge approximately
US$2,400/hour. A single submitted best program may be far cheaper to replay
than an entire interval; do not apply the full-audit timing to every winner.

Even lightweight control-plane traffic is not free. At the same 1,000 reports/s:

| Illustrative component | Assumption | Charge/hour |
| --- | --- | ---: |
| Result API Lambda duration | 512 MB, 50 ms/report | US$1.50 |
| Result API Lambda requests | One invocation/report | US$0.72 |
| HTTP API result requests | 3.6 million requests/hour, first-tier rate | US$3.60 |
| DynamoDB writes | Six transactional items, each at most 1 KB, per report: 12 WRUs/report | US$27 |

This is a **partial component model for the optional AWS deployment**, not the
bill for the selected DigitalOcean server or a complete hosting quote. The write
count is illustrative; receipt, outbox, ingestion, indexes, aggregation, lease,
and verification transitions may require more writes. SQS, relay/ingestion
functions, reads, storage, object requests, CDN/egress, authentication, logs,
failed attempts, and other visitor API calls are additional. Batching uploads
less frequently can lower request cost while short local compute slices and
stop controls stay responsive. A change in upload frequency must preserve
bounded data loss, pending progress, and lease recovery semantics.

### EC2 and other providers

The required portable runtime makes fixed-capacity hosting an implementation
choice rather than a rewrite. Price examples below are **per machine**, not
quotes for a 5,000-session deployment or a 1,000-worker verification fleet.

| Host example | CPU/RAM | Listed compute price | Persistent-operation reference |
| --- | --- | ---: | ---: |
| **Selected DigitalOcean Regular Basic** | **1 shared vCPU, 512 MiB** | **US$0.00595/hour** | **US$4 monthly cap; 10 GiB SSD and 500 GiB transfer included** |
| EC2 `c7g.xlarge` | 4 ARM vCPUs, 8 GiB | US$0.145/hour | US$105.85 at 730 hours |
| EC2 `c7g.4xlarge` | 16 ARM vCPUs, 32 GiB | US$0.58/hour | US$423.40 at 730 hours |
| DigitalOcean CPU-Optimized | 4 dedicated vCPUs, 8 GiB | US$0.125/hour | US$84 monthly cap |
| DigitalOcean CPU-Optimized | 16 dedicated vCPUs, 32 GiB | US$0.50/hour | US$336 monthly cap |

Sources: [AWS regional EC2 price list](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonEC2/current/us-east-1/index.csv)
and [DigitalOcean Droplet pricing](https://www.digitalocean.com/pricing/droplets).
AWS disks, public IPv4, traffic, load balancing, backups, and operations are
extra; DigitalOcean plans include specified disk/transfer allowances, but
backups and service operations still need budgeting. Monthly caps and currency
must not be mistaken for directly equivalent hourly billing across providers.

For scale, if one EC2 vCPU delivered the same audit throughput as one of the
illustrative 20-second Lambda workers, 1,000 worker equivalents would require
about 63 of the 16-vCPU instances, or US$36.54/hour in listed EC2 compute.
This is a sizing illustration, not a cross-CPU benchmark: vCPU topology,
memory allocation, architecture, contention, scheduling, and actual evaluator
performance must be measured. One US$0.58/hour machine does not replace the
entire US$120/hour example workload.

Lambda allocates CPU in proportion to configured memory; AWS documents about
one vCPU equivalent at [1,769 MB](https://docs.aws.amazon.com/lambda/latest/dg/configuration-memory.html).
Giving a CPU-bound verifier only 128 MB does not preserve its speed while
magically reducing its compute bill. Benchmark memory/runtime combinations
and price by completed verified work, including checkpoint overhead.

Lambda is attractive for intermittent, uncertain, or bursty arrival rates.
Continuously busy trusted verification is a strong candidate for EC2 or
dedicated CPU hosting. DigitalOcean is a verified alternative price reference;
Hetzner also offers [dedicated-resource options](https://www.hetzner.com/cloud/),
but obtain a current location/tax/capacity quote rather than relying on an
unverified headline price. Shared-vCPU entry plans are not a sustained-compute
capacity promise.

Moving only workers to EC2 does not remove API Gateway, DynamoDB, or queue
charges from an AWS control plane. Self-hosting the entire portable stack
can change those costs too, at the cost of database/queue/storage operations
and availability work. Local hosting avoids a cloud rental charge but still
uses the owner's electricity, hardware, storage, uplink, and operating time.

Q5 selects the smallest Basic Droplet; the larger-host prices above remain
comparison references, not current recommendations to purchase them. The
trusted audit examples are workload warnings, not charges added automatically
to this host: unsupported load waits rather than creating paid cloud workers.
Benchmark identical known intervals and winner jobs on the local computer and selected
Droplet, with Lambda as a portability/cost comparison. Record results/second,
CPU-seconds, configured memory, end-to-end cost per accepted interval,
checkpoint overhead, idle utilization, and retained data size. Compare both
steady-state and bursty load, with the same Q2 assurance level. Select hosting
from those measurements; reducing validation silently is not a hosting saving.

## Implementation sequence

1. **Establish the browser correctness baseline.** Extract candidate-range
   codecs and a resumable C++ interface; compile a single-worker WASM build.
   Implement WGSL state operations and direct evaluation. Compare exact
   results against the canonical native evaluator before connecting volunteers.
2. **Implement local Solve and stop controls.** Ship all four stop modes,
   CPU/GPU selection, intensity, worker cancellation, visibility behavior,
   clock/deadline handling, and recoverable local submission storage. Exercise
   100-candidate runs on CPU and GPU, including deliberately tiny batches.
3. **Implement the complete local server.** Add the shared domain handlers,
   SQLite state/queue/outbox adapters, local object store, supervised API
   and worker processes, recovery scheduler, and one-command startup. Prove
   offline guest solving and persistence without AWS credentials.
4. **Implement the Lambda queue adapters.** Add the infrastructure as code,
   DynamoDB/S3 records, SQS queues and dead-letter handling, transactional outbox,
   guest-session admission, reservations, exact accounting, 202 receipts,
   checkpointed native replay/audits, aggregation, and scheduled recovery. Run
   the shared adapter contracts and local/AWS campaign parity checks.
5. **Add optional accounts.** Implement the accepted Google and GitHub login
   providers (Q1 option A), transactional
   guest-history claiming, saved preferences, cross-device history, logout,
   account deletion, and opt-in public attribution. Implement the required
   public Contribution Credit leaderboard with idempotent credit adjustments
   and bounded ranking snapshots. If Q2 D is accepted, add separate Reliability
   evidence, versioned adaptive scheduling, random checks, and demotion; do not
   expand the step-1 evaluator baseline to include these coordinator features.
6. **Validate the selected Basic Droplet.** Apply accepted Q5 and the
   low-memory deployment requirements. Measure peak RSS, disk/WAL growth,
   sustainable sessions, verification service time, and queue recovery. Exercise
   Q3's 5,000-session target and the reference API rates as stress tests; publish
   any capacity gap instead of claiming the US$4 machine is sufficient. Q2/Q4
   remain decisions about assurance and overload; no automatic host upgrade or
   unbudgeted cloud spillover is allowed.
7. **Optimize from evidence.** Add validated GPU reductions, multiworker CPU
   mode, and access-based generalization after correctness and cancellation
   remain stable. Keep the direct evaluators as differential references.

No native throughput ratio, volunteer count, or previous length-16 cost
extrapolation is a browser performance commitment. Benchmark on fixed ranges
at lengths 8 and 9 and representative long-running ranges, with preparation,
GPU work, CPU completion, readback, and accepted server throughput reported
separately. Record browser/OS/device, backend, intensity, and versions.

## Acceptance criteria and verification plan

The website is ready for the public-scale launch only when the following are
demonstrated:

| Area | Required evidence |
| --- | --- |
| Selected Basic Droplet | Deploy prebuilt Linux artifacts to the 512 MiB/one-shared-vCPU/10 GiB host; measure memory headroom and disk/WAL growth with TLS, API, durable queues, and one bounded replay worker active. No AWS credentials or runtime bills are required for this deployment. |
| Fixed-host overload | Saturate CPU, memory, queues, and low-disk thresholds; preserve acknowledged work, show waiting/pending results, keep Stop responsive, and create no automatic paid spillover or host upgrade. |
| Complete local deployment | One documented command starts the actual site, API, durable queues/state, evaluator, verification/audits, and recovery on Apple silicon; guest solving works with outbound network disabled and no AWS credentials after build/bootstrap. |
| Deployment parity | Identical fixed campaigns on local and Lambda profiles produce equal canonical outcomes, ties, coverage, and contribution accounting under the same assurance policy. |
| Local durability and migration | Stop/restart the local stack without deleting volumes, then migrate a quiesced campaign to AWS and back; receipts, checkpoints, exact IDs, and coverage survive with epoch fencing and no double allocation. |
| Portable worker hosting | The same logical verification job/checkpoint resumes locally, on the selected Basic Droplet, and under the Lambda wrapper. |
| Guest participation | A fresh browser starts a 100-candidate run without login or installation; provider failure does not block guests. |
| Optional login | Guest work attaches exactly once after login; sign-in does not start computation, reset limits, or duplicate credit. |
| Count limit | On CPU and GPU, 100 distinct IDs are assigned and assessed with no batch overrun; retries, audits, and clipped generalized families do not exceed the allowance. |
| Duration | An accelerated-clock test reaches the chosen elapsed deadline while active, paused, or hidden and submits no later dispatch or lease request. |
| Local deadline | The Sydney 6 am example, timezone changes, DST gaps/repeated times, and sleeping beyond the deadline resolve or reject as specified. |
| Stop responsiveness | CPU slices yield and GPU dispatches stay short on supported devices; measure stop latency and handle a non-cooperating worker without falsely completing its unit. |
| CPU fallback | WebGPU absent, disabled, device-lost, or self-test-failed still permits CPU work; a switch keeps the original allowance and expiry. |
| Exactness | Exhaustively compare lengths 1–3 and varied instruction budgets against native results; exercise wrapped operands, self-modifying stores, cycles, late halts, nibble word boundaries, and overflow/error paths. |
| Range arithmetic | Test length-16 IDs `0`, `2^64 - 1`, exclusive endpoint `2^64`, carry across 32-bit words, intervals crossing those boundaries, and generalized interval clipping. |
| Exact continuation | Checkpoint/resume midway through a long candidate gives the same terminal result and score as uninterrupted native execution; a timeout never becomes a cycle. |
| Recovery | Close the tab, kill the browser worker, lose network, expire a lease, lose site storage, and terminate a Lambda invocation; durable receipts survive, accepted work remains credited, and unfinished work is retryable. |
| Idempotence | Duplicate, delayed, overlapping, conflicting, and already-reassigned submissions never double coverage or personal credit. |
| Trust | Malformed results, omitted winners in audit fixtures, oversized tie sets, provider/session failures, and audit disagreements are rejected or remain visibly pending/disputed. |
| Omission policy | For Q2 C and replicated Q2 D work, test an empty/low false report against an honest replica, conflicting ties, differing pruning partitions, replica retries, and matching malicious identities. Detect discrepancies without double coverage; colluding agreement must never be labeled proof. |
| Adaptive Reliability | If Q2 D is selected, use seeded selection and a fake clock to test promotion only from qualifying independent evidence, nonzero checking, policy-version receipts, risk limits, aging, backend/version requalification, confirmed-error demotion, colluding identities, and bounded audit queues. Unchecked credit cannot promote Reliability; pending disputes cannot falsely identify a culprit. |
| Public leaderboard | Public readers can view lifetime/recent alias rankings and search/validation breakdowns. Duplicate delivery, task splitting, guest linking, opt-out, deletion, and later credit corrections do not inflate totals or expose private identifiers; replica credit never doubles unique coverage. Both deployment profiles produce equal ledger totals. |
| Certificate boundaries | Any future certified path rejects fabricated access masks, gaps, overlaps, changed semantics, and incomplete cycle witnesses; unsupported intervals remain ordinary or unresolved work. |
| Browser support | Test supported current Safari and Chrome on Apple silicon plus a CPU-only browser path; add Windows GPU coverage before advertising Windows support. |
| Multiple tabs | A second tab cannot silently start another run or exceed a shared run allowance; explicit takeover preserves expiry and releases old leases. |
| Accessibility | Solve, configuration, Pause, Stop, progress, errors, and sign-in work with keyboard and screen readers without relying on color alone. |
| Operations | Stress the selected Droplet against 5,000 sessions, 5,000 API requests/s, and the reference 10,000/s burst; report actual sustainable capacity and any Q3 gap. Demonstrate waiting/backpressure, responsive Stop, bounded memory/disk, and pending verification without auto-upgrading the host. Separately test AWS quotas/throttles for that adapter. |
| Outbox and delivery | Crash before/after database commit, queue publish, and acknowledgment; duplicate, reordered, delayed, stream-expired, and DLQ-redriven events never lose work or double credit. |
| Lambda continuation | Force timeouts during compute, S3 checkpoint upload, and conditional checkpoint commit; the next invocation resumes the last trusted revision, and a healthy many-slice job never becomes a false cycle or poison message. |
| Queued acknowledgment | A 202 response displays pending validation; browser restart can recover the receipt; only ingestion and independent replay advance their respective reported/validated states. |
| Recovery sweep | Delay TTL cleanup and index propagation, exhaust queue retention in a test fixture, and interrupt scheduled sweeps; durable jobs are re-notified and expired leases cannot be claimed. |
| Persistence scaling | Load tests demonstrate no per-result global hot item, bounded transaction sizes, correct interval splitting, and idempotent progress-shard updates. |

Tests involving scheduling use a fake clock and injectable evaluator/network
failures; they must not require waiting hours or depending on actual GPU
failure. Hardware benchmarks complement deterministic contract tests, not
replace them. Browser capability claims are based on successful feature tests
and a published tested matrix, not a user-agent string alone.

## Scope boundaries

This proposal does not require payments, prizes, mining, a native installer,
an extension, or a PWA installation. It does not promise execution after the
page closes, guaranteed overnight background work, exact utilization control,
or a fixed finish time for arbitrary candidates. A GPU instruction cap cannot
weaken the exactness contract.

The volunteer-facing page explains the problem and participation controls;
internal lease IDs, evaluator versions, and verification machinery belong in
technical status and operator views.

## Technical sources

Browser capabilities and AWS service behavior were checked on 5 December
2026. Implementation must repeat browser capability checks and verify the
selected AWS Region/account quotas before deployment. AWS references are
also linked beside the architectural constraints they support above.

- [Chrome WebGPU overview](https://developer.chrome.com/docs/web-platform/webgpu/overview):
  documents compute-capable WebGPU and browser/platform support. Runtime
  adapter availability still needs checking.
- [WebKit features in Safari 26.0](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/):
  documents Safari's WebGPU release. Do not assume every older Safari or OS
  combination supports the required worker and GPU paths.
- [WGSL specification](https://www.w3.org/TR/WGSL/): defines integer types and
  notes the absence of a concrete 64-bit integer type, motivating the two-word
  representation.
- [WebGPU specification, abuse of capabilities](https://www.w3.org/TR/webgpu/#abuse-of-capabilities):
  allows browser throttling of background operations. Hidden-tab continuation
  cannot be a reliability guarantee.
- [Emscripten pthreads documentation](https://emscripten.org/docs/porting/pthreads.html):
  describes SharedArrayBuffer and cross-origin isolation requirements for
  pthreads. The single-worker WASM baseline avoids making these a prerequisite.
- [API Gateway quotas](https://docs.aws.amazon.com/apigateway/latest/developerguide/limits.html):
  review the account/Region request-rate and burst quotas against the load-test
  targets; an API quota alone does not establish downstream worker capacity.
- [DynamoDB Streams](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Streams.html):
  stream history is retained for 24 hours, so the outbox needs a durable
  reconciliation path beyond stream delivery.
