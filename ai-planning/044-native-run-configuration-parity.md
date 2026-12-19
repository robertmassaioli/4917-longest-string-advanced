# 044: Native solver run configuration parity

## Status

Proposed. No implementation changes are included in this document.

## Summary

Bring the web app's run setup options into the Qt native solver so a volunteer
can configure the same run policies on desktop and through the CLI. Reuse the
native coordinator as the single owner of these settings and run lifecycle;
the GUI and CLI must read and change the same saved configuration.

Preserve the user's intent across clients where it makes sense, while mapping
web-only evaluator names to native capabilities. For example, the web app's
WebGPU option becomes native Metal GPU on supported Macs, and CPU uses the
native CPU backend. Native settings must never claim to use WebGPU or WASM.
The coordinator must report the effective backend and active run limits so
the UI and CLI status remain truthful.

## Current behavior

The web run-configuration page saves these choices locally:

- Run type: keep going, scheduled, run for a duration, or run until a range
  count or local date and time.
- Compute method: automatic, WebGPU, or WASM CPU.
- CPU worker count: automatic or 1–8 workers.
- Intensity: low, balanced, or high.
- Maximum ranges requested per lease: 1–5, constrained further by the speed
  estimate, run limits, and server lease policy.
- Send results immediately: an advanced option that uploads one completed
  range per request.
- Schedule weekdays, local start/end times, and an IANA time zone; duration
  and deadline units/fields; local date-time ambiguity selection where needed.

The native app currently offers only continuous run/pause/resume/stop controls,
pause-on-battery and reduced-resource preferences, and a lease request for one
candidate range at a time. Its coordinator stores one active assignment and one
submission outbox row. The native solver has Metal and CPU backends; the GUI's
Solver & performance page does not yet provide comparative benchmark results.

## Goals

- Provide equivalent run intent in the native settings page, with clear
  platform-specific labels and honest capability states.
- Make settings available to both the Qt GUI and `4917-agent` CLI through the
  same per-user coordinator.
- Persist settings and active run policy safely across app restarts, account
  switching, coordinator restarts, and system sleep.
- Ensure count, duration, deadline, schedule, batch, and upload policy are
  enforced by the coordinator, not only by GUI controls.
- Show the active policy, selected backend, benchmark rate, allocated ranges,
  and remaining run limit in status output and the desktop overview.
- Preserve canonical range processing, evaluator certification, lease
  ownership, checkpoint, outbox, and durable receipt guarantees from Proposal
  041.

## Non-goals

- Adding WebGPU or WASM to the native application.
- Changing server-side campaign allocation policy or lease duration.
- Replacing the browser run settings or sharing browser local storage with the
  native app.
- Allowing configuration edits to mutate a lease already in progress.
- Changing the native evaluator's certification identity based on run settings.

## Proposed settings and behavior

### Run policy

Store a run policy as a versioned object keyed by account identity and campaign
ID. Keep machine resource preferences, such as pause-on-battery, in the
existing per-user device settings. This prevents one signed-in account from
silently inheriting another account's run limit while retaining host-level
preferences.

| Web option | Native equivalent | Coordinator behavior |
| --- | --- | --- |
| Just keep going | Keep processing | Continue requesting work until paused, stopped, campaign exhaustion, or an account/lease error. |
| Scheduled | Weekly schedule | Use selected weekdays and local start/end times. Pause new work outside the window and resume at the next window while the coordinator is running. |
| Run for | Active duration | Count eligible running time; pause time and time outside a configured schedule do not consume the duration. Persist remaining time across restarts. |
| Run until a range count | Completed range limit | Stop requesting work after the configured number of complete ranges; do not count a partial or expired range. |
| Run until a date and time | Absolute deadline | Parse the selected local date/time and IANA zone once, persist its UTC instant and zone, and stop acquiring work at that instant. |

At a policy boundary, stop leasing promptly and stop current computation at a
safe solver checkpoint. An incomplete range does not count as complete. Resume
may continue the saved assignment only while its original lease remains valid;
the fixed server lease expiry still takes precedence over a run deadline or
duration. Handle daylight-saving gaps and repeated local times explicitly,
matching the web app's validation and offset choice.

### Compute method, workers, and intensity

Replace web-specific names with native choices:

- **Automatic:** select the fastest available certified native backend from a
  recent local benchmark, preferring Metal when it is available and measured
  faster, then falling back to the configured CPU backend when Metal is
  unavailable or fails. Show the actual backend for each assignment.
- **Metal GPU:** available only on supported macOS devices with a certified
  Metal evaluator. Do not silently fall back when the user explicitly selects
  this option; surface the error and allow switching to Automatic or CPU.
- **CPU:** use the portable native solver. Support the selected worker count
  only when the backend can partition an assignment and merge canonical
  outcomes. If CPU multicore support is not available on a platform, disable
  unsupported counts with an explanation rather than reporting unused workers.
- **CPU workers:** Auto or 1–8. Auto follows the web rule
  `min(8, max(1, logical processors - 2))`; the coordinator clamps this to the
  backend and platform's actual limit. Metal selection does not imply that CPU
  workers are used.
- **Intensity:** Low, Balanced, or High. Define these as resource policies,
  not solver-semantic changes: Low limits concurrent CPU workers and inserts a
  documented rest between solver slices; Balanced uses the recommended worker
  count and standard slice pacing; High uses the configured worker count and
  avoids intentional pacing. Keep the existing reduced-resource preference as
  a compatibility alias for Low until it can be migrated cleanly.

The device check should measure native Metal and CPU paths without requesting
server work. Save the last successful result locally with timestamp, hardware,
backend/build identity, worker count, and measured rate. Before the first run
with no valid saved result, offer a comparative check and show the estimated
time for one complete 9-nibble candidate range. Automatic selection must use a
result for the current evaluator build and compatible hardware profile; stale
or unreadable results are ignored.

### Lease batching and result delivery

Expose a maximum of 1–5 ranges per lease request, as in the web UI. The server
may return fewer. The coordinator must durably save every returned assignment
before beginning any of them, process assignments sequentially in the first
release, and persist independent checkpoints and lease metadata for each. It
must not request the next batch until the current batch's work is completed or
its assignments are safely accounted for. Existing account-scoped storage must
be extended from its single-row active-work model to a bounded assignment
queue without allowing duplicate leasing or cross-account resume.

Keep “Send results immediately” as an advanced/testing option. When enabled,
submit each completed range as soon as its outbox record is durable. When
disabled, continue saving each completed result durably, then submit compatible
completed results together in a batch. On stop, shutdown, network loss, lease
expiry, or account switch, do not discard results; retain them in the durable
outbox and report whether the server has acknowledged a receipt. Immediate
upload should be the default, matching the native app's current behavior.

Batch size must never override the run's remaining range count, duration,
deadline, certified server limits, or lease expiry. Recompute a safe request
size using the latest successful benchmark and the same bounded processing
window used by the web planner; if no valid rate is available, request one
range rather than over-allocating work.

### Settings interface and CLI

Add a structured “Run settings” section to the Qt Settings page, grouped into
Run policy, Schedule or Stop condition, Evaluator, and Result delivery. Hide or
disable fields that do not apply to the selected policy. Show inline validation
for empty weekday sets, invalid time zones, non-positive limits, ambiguous
local deadlines, unsupported CPU worker counts, and stale benchmark data.

Saving settings affects the next lease request. When a run is active, display
the saved configuration separately from the active run snapshot and explain
that changes take effect after the current run is stopped or reaches its limit.
Provide a deliberate “Apply after current range” option only if the coordinator
can preserve the current assignment safely.

Add CLI parity through the same coordinator configuration API:

```text
4917-agent config show [--json]
4917-agent config set --mode keep-going|schedule|duration|count|deadline ...
4917-agent config reset
4917-agent run [--detach] [--json]
```

Allow run-specific flags as overrides for one invocation, but do not silently
persist command-line overrides. Print the effective policy and its source
(saved setting or invocation override) in human and JSON status. The GUI's
“Copy CLI commands” section should include the current saved configuration in
a safely quoted form.

## Data model and compatibility

Introduce a versioned native `RunConfiguration` model shared by GUI, CLI, and
coordinator. It should include policy type, schedule fields, duration/deadline,
range limit, backend preference, CPU worker preference, intensity, requested
lease range maximum, and upload policy. Validate and normalize at load time.

Persist it atomically in the existing native per-user configuration store,
with account/campaign ownership for run policy and a device-level namespace
for resource preferences. Add a schema/configuration version and migration
from the existing `pauseOnBattery` and `reducedResourceMode` values. Preserve
those preferences when older app versions are upgraded. Unknown or invalid
values fall back to safe defaults and are reported in diagnostics without
preventing login or result recovery.

Persist the active run snapshot, its start/deadline accounting, completed-range
count, requested and allocated assignments, and upload policy with the
existing coordinator state. On restart, reconstruct remaining duration and
schedule eligibility from durable timestamps; use monotonic time while the
process is alive to resist wall-clock adjustments. Never extend a server lease
from local timing state.

## Implementation plan

1. [ ] Inventory existing web configuration validation, scheduling, batch
   planning, and timeout behavior; document the parity rules in shared native
   configuration types.
2. [ ] Add versioned `RunConfiguration` persistence, account/campaign scoping,
   safe defaults, validation, and migration of current native resource
   preferences.
3. [ ] Extend coordinator status and IPC with effective settings, active run
   snapshot, completion counters, and validated configuration updates.
4. [ ] Implement keep-going, scheduled, duration, count, and absolute-deadline
   policies in the coordinator, including safe checkpoint boundaries and
   restart recovery.
5. [ ] Add native comparative device benchmarks and local storage for the
   latest successful result; implement truthful Automatic/Metal/CPU selection.
6. [ ] Implement configurable CPU workers and Low/Balanced/High resource
   policies with backend-specific capability reporting.
7. [ ] Extend durable assignment storage and lease handling to support the
   configured maximum of 1–5 returned ranges, processing them sequentially.
8. [ ] Add immediate and batched result delivery policies using durable
   account-scoped outbox records and receipt confirmation.
9. [ ] Build the Qt run settings form with conditional fields, validation,
   saved-versus-active configuration state, and estimated range completion.
10. [ ] Add CLI `config` commands and invocation overrides that control the
    same per-user coordinator without changing settings unintentionally.
11. [ ] Document settings and platform capability differences; update the
    native desktop mockup and release notes.

## Verification strategy and acceptance criteria

### Policy and persistence

- Verify each run type's start, pause, resume, stop, completion, and restart
  behavior against a deterministic clock and fake coordinator.
- Verify schedule weekday boundaries, overnight intervals if supported by the
  web behavior, daylight-saving gaps/repeats, system sleep/wake, and timezone
  changes.
- Verify duration excludes paused time, count increments only on completed
  ranges, and deadlines persist as an unambiguous UTC instant.
- Verify settings are isolated by account and campaign, invalid saved settings
  normalize safely, and legacy battery/reduced-resource preferences migrate.

### Solver selection and resource controls

- Verify Automatic uses only certified backends and reports the backend that
  actually processed each assignment.
- Verify explicit Metal and CPU preferences never silently change backends.
- Compare CPU worker counts against canonical range results, including merged
  winner ties and interruption/checkpoint restoration.
- Verify Low, Balanced, and High alter only resource scheduling, not canonical
  solver results or evaluator identity.

### Assignment and results

- Verify lease requests respect settings, server caps, remaining limits, and
  benchmark-derived safety bounds; persist every assignment before solving.
- Restart between queued assignments and prove no assignment is duplicated,
  lost, or resumed under another account.
- Verify immediate uploads, batched uploads, offline retries, stable
  submission IDs, durable receipts, and rejection handling.
- Verify stopping or reaching a policy boundary leaves incomplete work
  checkpointed only while its original lease remains valid and never counts it
  as a completed range.

### User interface and CLI

- Verify GUI controls round-trip to coordinator configuration and status.
- Verify CLI settings and overrides produce the same coordinator behavior as
  equivalent GUI settings, including JSON output.
- Verify mobile/compact window layouts, keyboard navigation, and validation
  messages for every conditional settings group.

The proposal is complete when a user can configure the native app or CLI with
the equivalent of the web run settings, start and resume the same account-owned
run through the coordinator, observe the effective native backend and limits,
and receive durable receipts without risking duplicate or expired work.

## Numbering note

The proposal validator currently reports a duplicate number `029`, so it
cannot choose the next number automatically. This document uses `044`, after
the highest existing proposal number `043`; the older duplicate is not changed
here.

**Created:** 2026-12-19
