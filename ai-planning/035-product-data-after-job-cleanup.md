# 035: Product data retained after candidate-range job cleanup

**Status:** Implemented in the local SQLite runtime
**Created:** 2026-12-10

## Summary

The local runtime now finalizes accepted ranges by projecting the selected
result into the bounded product tables, applying account effects, and deleting
all operational attempts and receipts for that range in one SQLite
transaction. Contributor rows include only credited accepted jobs; a selected
result with no credited contributor can still retain its winning program
without attributing it to an account. Admin selection is connected through
the domain port; this change does not add an admin HTTP or UI screen.

Delete operational jobs and their receipts after the candidate range is fully
adjudicated, required winner replay and ingestion finish, and all credit and
Reliability changes are committed. Retain only durable data the application
still uses: account aggregates, campaign progress, and a bounded leaderboard
projection of validated programs. Do not retain a completed job or a duplicate
per-job/range audit summary.

For the winner leaderboard, keep the top **100 distinct output-length batches
per program length**. A batch groups every retained program with the same
program length and output length. The proposal keeps all ties in each retained
batch, so the number of score batches is bounded at 100 while the number of
programs in a tied batch is not strictly bounded.

This changes Proposal 029 Q5's compact-decision-retention rule: finished job
history is discarded after product effects are committed. The validation,
trust, adjudication, Reliability, and credit rules in Proposal 029 remain in
force until cleanup eligibility.

## Product data that outlives a job

| Product need | Retained data | Why it remains |
| --- | --- | --- |
| Contribution leaderboard | Lifetime Search and Validation totals on the account, plus bounded daily totals if the last-30-days view remains | Display current and recent contribution without scanning award events. |
| Reliability and trust | Current Reliability and administrator-managed trust status on the account | Gate new assignments and determine assurance policy for future work. Do not retain a per-job event log after the job is terminal. |
| Campaign allocation | Allocation cursor, active/expired work, and a completion frontier with temporary markers for out-of-order completions | Prevent losing or reissuing work and calculate progress without keeping completed jobs. Remove sparse completion markers when the frontier advances past them. |
| Validated winner leaderboard | Top 100 distinct output-length batches for each program length, with candidate membership and account attribution | Show the strongest validated programs and identify the contributing accounts after source jobs are deleted. |

For every retained program, persist the candidate ID and an explicit
many-to-many mapping to every account whose successful, accepted work
contributed to finding that program. Store those account IDs in a child table
keyed by the program and account, not only as a batch-level contributor list.
If two accepted accounts found or independently confirmed the same program,
both accounts map to that one program. Preserve each contributor's role and
assurance label so the leaderboard can describe how it was found after the
jobs are deleted. Do not attribute rejected, invalid, or inconsistent outlier
work as a successful contribution.

The program text is derived from the candidate ID and program length, so it
need not be stored repeatedly. Join contributor account IDs to current aliases
and RoboHash IDs at read time; do not copy aliases or provider details into
winner rows. Do not keep lower-scoring program results or the original
receipts after they fall outside the retained leaderboard batches.

## Leaderboard batch storage

Use product-facing tables rather than retaining jobs. The batch table stores
each distinct output-length group; one program row represents each candidate
in a retained group; and the contributor table records which accounts worked
on that specific program:

```text
leaderboard_score_batches
  campaign_id
  semantics_revision
  program_length
  output_length
  PRIMARY KEY (campaign_id, semantics_revision, program_length, output_length)

leaderboard_programs
  campaign_id
  semantics_revision
  program_length
  output_length
  candidate_id
  PRIMARY KEY (campaign_id, semantics_revision, program_length, candidate_id)
  FOREIGN KEY (campaign_id, semantics_revision, program_length, output_length)
    REFERENCES leaderboard_score_batches

leaderboard_program_contributors
  campaign_id
  semantics_revision
  program_length
  candidate_id
  contributor_account_id
  contribution_role          -- primary, replay, or tie-break
  assurance_label            -- trusted or untrusted at assignment
  PRIMARY KEY (..., candidate_id, contributor_account_id)
  FOREIGN KEY (..., candidate_id) REFERENCES leaderboard_programs
```

`campaign_id` and `semantics_revision` keep incomparable campaigns or evaluator
versions from being mixed. If product policy later defines one compatible
global board, it may combine those partitions at read time. `score_rank` is
derived by ordering batches by descending output length within each program
length; `program_count` is derived by counting program rows in the batch. Keep
the distinct-program row separate from contributor memberships so one
program with several contributors is counted once in the batch and still
shows every account that worked on it.

When an accepted result arrives, the transaction inserts or merges its
eligible candidate entries and contributor mappings, orders distinct output
lengths for each program length, and removes score batches below rank 100. The
entire tie at rank 100 is retained. Batch counts use distinct candidate IDs,
not contributor memberships. For each candidate, add every account attached
to a successful accepted job that produced or corroborated that candidate;
make insertion idempotent on the program/account key.

The 100-batch limit bounds score diversity, not total rows: a popular score can
have many tied programs and contributors. This is intentional so the board
does not arbitrarily discard ties. If a hard byte or row cap is needed later,
that would change the all-ties behavior and needs a separate decision.

## Credit and trust behavior

Follow [Proposal 034](034-credit-allocation-and-trust.md)'s proposed starting
weights: each successful fully validated job included in the accepted range
decision earns one Credit in its Search or Validation category and one
Reliability point after the decision is final. Passing individual validation
alone does not increase Reliability; do not grant the point until adjudication
accepts the result. Apply Credit only after the Proposal 029 range decision and
required winner checks are complete. A trusted
primary follows the trusted assurance path; trusted status does not multiply
rewards. A valid matching verifier that was already active may earn its own
Validation Credit and be included as a contributor. Rejected, invalid,
unselected, expired-without-submission, and unresolved jobs earn no Credit.

Keep account Credit and Reliability aggregates separate. Update each account
aggregate atomically with the accepted product outcome and its idempotency
state. `leaderboard_program_contributors` preserves the account attribution
for each individual program after its source jobs are deleted; account totals
remain the source for contribution rankings.

## Cleanup boundary and transaction

A candidate range is cleanup-eligible only when:

1. Individual result validation and range adjudication are terminal.
2. Any required replay, tie-break, or administrator review is resolved.
3. Required server-side winner replays and dependent ingestion have finished.
4. Credit, Reliability, winner-program contributor mappings, and
   campaign-progress updates have
   committed.
5. No queued, assigned, submitted, outbox, or other dependent work can still
   affect the range.

In one retry-safe transaction, recheck eligibility, commit any remaining
product projections, then delete operational jobs, receipts, per-job reports,
lease histories, and job-linked payloads. Keep the campaign allocation state,
account aggregates, and leaderboard score batches, programs, and contributor
rows. No archival completed-job row or per-range summary remains. An expired
assignment is not cleanup-eligible while its queue job can be reassigned. A
late submission remains rejected under Proposal 029's lease-generation rule.

## Consequences and recovery

- Winner pages can show only programs retained in the top 100 distinct score
  batches for their program length and campaign/evaluator partition. A
  contributor's lower-scoring results are discarded and are not a personal
  history archive.
- If a retained winner is later invalidated, remove its membership and
  recompute the retained batches from what remains. Since lower batches were
  deleted, the board may contain fewer than 100 batches until new results fill
  the gap. Reconstructing all discarded results requires rerunning the
  affected campaign; the deleted jobs cannot be used as a backfill source.
- No per-job audit trail remains after cleanup. Before enabling this policy,
  confirm no support, abuse, or administrative workflow requires one. If one is
  later needed, export a bounded report outside the operational database under
  a separately decided retention policy.
- The public leaderboard can continue to show account aliases and RoboHash
  avatars by joining retained account IDs to current account settings. Alias
  changes do not rewrite candidate result batches.

## Acceptance criteria

- A fully adjudicated and ingested range has no operational job, receipt, or
  per-job payload rows after cleanup.
- Accepted account Credit and Reliability totals remain correct and are not
  applied twice when adjudication or cleanup retries.
- The winner board stores at most 100 distinct score batches for each
  `(campaign, semantics revision, program length)` partition and retains all
  candidate ties in those batches.
- A score batch groups by both program length and exact output length; equal
  output lengths at different program lengths are separate batches.
- Every retained candidate program has a durable mapping to all accounts whose
  successful accepted jobs produced or corroborated it, including each
  account's job role and assignment-time assurance label. Multiple accounts
  map to one program without inflating the batch's distinct-program count.
- Candidate IDs, score values, evaluator semantics, and all contributor
  mappings needed by leaderboard reads survive cleanup.
- Active or review-pending work is never deleted; expiry returns the same job
  to the queue under the existing lease rules.
- Campaign progress remains correct after completed job deletion, including
  out-of-order completion and restart.
- The cleanup and leaderboard writes are transactional, restart-safe, and
  idempotent.

## Decision requested

Accept or revise these starting choices:

1. Retain the top 100 **distinct score batches**, rather than the top 100
   individual programs, per program length and campaign/evaluator partition.
2. Retain every tied program in those batches, accepting that one large tie can
   exceed a strict storage cap.
3. Discard all lower-scoring winner data and completed job history; campaign
   rebuild is the recovery path if a retained result is later invalidated.
