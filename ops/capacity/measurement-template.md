# Proposal 018 capacity measurement record

## Run identity

- Date/time and operator:
- Git revision and profile filename/hash:
- Random seed:
- Deployment/runtime version:
- Target and network path:

## Host profile

- Droplet plan / region / shared-vCPU details:
- OS/kernel and runtime versions:
- Memory limit and peak RSS:
- CPU utilization and throttling:
- Disk free space, WAL growth, fsync/storage latency:
- Network throughput and transfer:

## Workload and result

- Scenario and stage:
- Active sessions:
- Offered request rate and duration:
- Per-route offered/achieved rate, p50/p95/p99, status counts, errors, retries, scheduling lag:
- Queue depth and oldest item age:
- Verification service time and backlog drain time:
- Stop latency, pending-result behavior, and restart/recovery time:
- Result JSON and Markdown paths:

## Interpretation

- Sustainable observed envelope and saturation evidence:
- Gap against Q3's 5,000 active-session target:
- API-rate results kept separate from end-to-end workflow capacity:
- Limitations and follow-up runtime integration needed:

Never label the illustrative 1,420 requests/s proposal profile as current capacity. The selected Basic Droplet's shared-vCPU scheduling, total 512 MiB memory, disk/fsync, network, and included transfer behavior cannot be established by local emulators or cgroups. Q4 overload thresholds remain unselected; report observations without inventing thresholds.
