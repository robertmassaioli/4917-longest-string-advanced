# Proposal 018 capacity harness

This isolated Node.js tool runs an open-loop HTTP workload from a separate process. Each route's request start is scheduled from a fixed offered rate; scheduling lag is measured against that planned time so a saturated sender or target cannot make offered load appear lower. Per-route output includes offered, achieved, completed, response status counts, errors, retries, p50/p95/p99 latency, and p50/p95/p99/max scheduling lag. Percentiles use a bounded deterministic reservoir (20,000 samples per measure) while counters include every request.

There is no default target or default high-load run. `profiles/smoke.json` is a small example. The CLI requires a profile, target, and output path, defaults to loopback-only, requires `--allow-remote` for a non-loopback target, and requires `--confirm-high-load` above 10,000 scheduled requests or 100 offered requests/s. The provided isolated API reference profiles additionally require `--enable-reference-stress`. Those safeguards do not authorize sending traffic; use only a target explicitly approved for the run.

```sh
cd ops/capacity
bun run test
node cli.mjs --profile profiles/smoke.json --url http://127.0.0.1:8080 --output /tmp/p18-capacity.json
```

`profiles/reference-targets.json` records Proposal 018 scenarios. It covers the 10/100/500/1000/2500/5000 active-session five-minute staircase, 5,000-session mixed and synchronized arrivals, slow leases, stop/recovery, restarts, and storage faults. The two isolated API-rate profiles exercise `/api/config` at 5,000 req/s for ten minutes and 10,000 req/s for thirty seconds, and are gated by both `--enable-reference-stress` and `--confirm-high-load`. Seeded jitter is part of the session-mix event planner. [`illustrative-1420-rps.json`](profiles/illustrative-1420-rps.json) separately preserves the proposal's estimated route mix; this arithmetic estimate is not current measured or end-to-end capacity.

## Current integration boundary

This slice is a generic HTTP route runner plus deterministic session-mix planner. It does not create guest sessions, runs, leases, valid result payloads, or durable recovery state. The current API would need a workload adapter that tracks cookies/run/assignment IDs and produces valid content hashes. Its result path is one lease and one result unit per completion, so any future workload must be labelled synthetic and cannot be described as trusted validation throughput. Isolated route profiles can measure API rates without that workflow adapter.

The workload generator is a separate process from the target. A same-machine local emulator is useful for functional and scheduler checks only. It cannot establish the selected Basic Droplet's shared-vCPU scheduling, 512 MiB total-memory behavior, disk/fsync latency, network capacity, or included transfer. Use [the measurement record](measurement-template.md) and publish those dimensions alongside the report.
