# 034: Contribution credit allocation and trusted work

**Status:** Proposed  
**Created:** 2026-12-10

## Summary

Define a simple, server-assigned starting credit for each accepted candidate-
range job. Keep Contribution Credit separate from account Reliability and
administrator-assigned trusted status. Trust changes how much independent
checking is required; it does not multiply or discount the credit for a job.

**Recommendation:** Award **1 Credit** for each accepted full candidate-range
job, whether it is the primary search, replay, or tie-break. Award it once only
after the range decision and required winner checks are complete. This equal
starting weight matches the current assignment model: each role processes the
same full nine-nibble range.

## Starting weights

| Job role | Contribution category | Starting weight | When it earns credit |
| --- | --- | ---: | --- |
| Primary | Search | 1 Credit | The primary result passes individual validation and is selected by the final accepted range decision. |
| Replay | Validation | 1 Credit | The replay passes individual validation and is accepted as part of the final decision or corroborates an accepted trusted result. |
| Tie-break | Validation | 1 Credit | The tie-break passes individual validation and is one of the two results selected by the two-of-three decision, or an administrator selects it. |

The amount is fixed by the server and recorded with a credit-policy version
when the job is created. It is not based on client-reported speed, hardware,
wall-clock time, candidate scores, or the number of winners reported. Lease
expiry and reassignment do not create new credit units: credit belongs to the
accepted job, not an assignment generation, request, or submission retry.

## How trust affects credit

Trusted status is granted by an administrator and captured with the job when
it is assigned. A client cannot claim trust. The trust snapshot selects the
assurance path, as specified in [Proposal 026](026-account-roles-and-trusted-contributors.md)
and [Proposal 029](029-candidate-range-validation-state-machine.md):

- A trusted primary that passes individual validation and required winner
  checks can be accepted without a routine replay. It earns 1 Search Credit.
- An untrusted primary creates an independent replay. If both results pass and
  agree, each accepted job earns its 1 Credit: one Search Credit and one
  Validation Credit.
- If a trusted and untrusted valid result disagree, accept the trusted result
  under Proposal 029's trusted-result rule. The trusted job earns 1 Credit;
  the discrepant untrusted job earns none and receives the separate negative
  outcome specified by Proposal 029.
- If a verifier was already active when a trusted result was accepted, let it
  finish under Q7. A valid matching result earns 1 Validation Credit as
  corroboration. A discrepant result earns no Credit and cannot reopen the
  range.
- If two untrusted valid results disagree, award 1 Credit to each of the two
  matching, accepted jobs after a two-of-three decision. The outlier earns
  none. An indecisive range earns no Credit while it awaits review; if an
  administrator selects one passing result, only that selected job earns its
  role's 1 Credit.
- Individually invalid, expired without submission, rejected, or otherwise
  unselected jobs earn no Contribution Credit. Reliability changes still
  follow Proposal 029 and are independent of whether a job earns Credit.

Trust therefore changes the number of jobs normally needed for assurance, not
the per-job rate. A trusted path may produce less total Credit for a range
because it requires less duplicated work; no hypothetical replay Credit is
awarded for work that was never assigned and completed.

## Applying credit safely

1. Do not apply Contribution Credit when a result merely arrives or passes
   individual validation. Wait for the range's accepted decision, required
   server-side winner replay, and dependent ingestion to complete.
2. In one transaction, mark each selected job's current credited amount and
   update the account's Search or Validation aggregate. Marking the job and
   updating the aggregate together makes retries idempotent.
3. Apply the update once per accepted job, including both accepted jobs when
   pair validation agrees. Do not use a separate per-award ledger; this follows
   Improvement 4 in [Proposal 027](027-database-structure-improvements.md).
4. On cleanup, keep the account aggregates and any winning-result records the
   leaderboard needs, then delete completed job and receipt rows according to
   [Proposal 033](033-validation-evidence-cleanup.md). Do not retain duplicate
   job history merely to reconstruct already-applied credit.
5. If an accepted result is later corrected before cleanup, reverse or adjust
   the current account aggregate once using the source job's current credited
   state. Any post-cleanup correction must use the retained product record that
   caused the credit; it must not recreate or double-apply a deleted job.

## Why start at one Credit per role?

Primary, replay, and tie-break assignments all cover one complete nine-nibble
candidate range. Equal weights avoid making trust status or role selection a
pay-rate multiplier and implement Proposal 029 Q4's decision to credit every
accepted job once. Search versus Validation remains visible as a category,
while the lifetime total reflects the amount actually accepted.

Keep this as a fixed, versioned starting policy. Revisit the weights only if
the assigned unit changes or benchmark data shows that roles perform
materially different amounts of server-defined work. If weights change, new
assignments use the new version; existing assignments keep the version
recorded at creation.

## Acceptance criteria

- A primary, replay, or tie-break job receives at most 1 Credit, and only when
  the final accepted decision includes that job.
- An unsubmitted expiry, an invalid result, a rejected result, an outlier, and
  a result still under review receive no Contribution Credit.
- Trust changes the assurance path but never the amount assigned to an
  accepted job.
- Pair agreement credits both accepted jobs once; two-of-three agreement
  credits only the agreeing pair; an admin decision credits only the selected
  passing job.
- A trusted result accepted while an existing verifier is active does not
  spawn more work or reopen the range; a valid matching verifier may earn its
  one Validation Credit.
- Contribution Credit and Reliability remain separate account measures.
- Duplicate submissions, retries, reassignment, concurrent adjudication, and
  cleanup cannot duplicate credit or lose required leaderboard results.

## Decision requested

Accept or revise the starting policy: **1 Search Credit for an accepted
primary job and 1 Validation Credit for each accepted replay or tie-break job,
with no trust multiplier.**
