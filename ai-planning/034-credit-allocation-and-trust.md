# 034: Contribution credit allocation and trusted work

**Status:** Implemented in the local SQLite runtime
**Created:** 2026-12-10

## Summary

The live submission path now uses this policy: assigned candidate-range jobs
are linked to the validation state machine, and an on-time receipt is not
adjudicated until ingestion and all claimed-winner replays finish. Accepted
jobs update total, Search, and Validation Credit plus Reliability exactly once
inside the same database transaction as product retention and operational
cleanup. The state-machine tests remain useful for policy-level scenarios;
local-service tests cover the live path.

Define a simple, server-assigned starting credit for each successfully fully
validated candidate-range job. Every such job increases both Contribution
Credit and account Reliability. Keep the earned Reliability score separate
from administrator-assigned trusted status: the score changes with validated
work, while trusted status is an administrator-controlled assurance setting.
Trusted status changes how much independent checking is required; it does not
multiply or discount either reward.

In this proposal, a **successful fully validated job** is one whose result
passes individual validation and is included in the final accepted range
decision. It receives 1 Credit and 1 Reliability point after that decision is
final. Passing individual validation alone does not increase Reliability: the
result may still be contradicted by the range adjudication. A result identified
as an inconsistent outlier earns no positive Reliability point or Credit and
receives the three-way inconsistency penalty. This outlier exception applies
even if the trusted-result rule selects its answer in a three-result
adjudication; selecting an answer under that rule does not make the
inconsistent job successful for Credit or Reliability.

**Recommendation:** Award **1 Credit** for each successful fully validated
full candidate-range job, whether it is the primary search, replay, or
tie-break. It earns **1 Reliability point** only after its result is accepted
by the final range decision. Credit is applied after the range decision
accepts that job's result and required winner checks are complete. This equal
starting weight matches the current assignment model: each role processes the
same full nine-nibble range.

## Starting weights

| Job role | Contribution category | Reward | When it earns the reward |
| --- | --- | ---: | --- |
| Primary | Search | 1 Credit + 1 Reliability | The primary result passes individual validation and is selected by the final accepted range decision. |
| Replay | Validation | 1 Credit + 1 Reliability | The replay passes individual validation and is accepted as part of the final decision or corroborates an accepted trusted result. |
| Tie-break | Validation | 1 Credit + 1 Reliability | The tie-break passes individual validation and is one of the two results selected by the two-of-three decision, or an administrator selects it. |

The amounts are fixed by the server and recorded with a policy version when
the job is created. They are not based on client-reported speed, hardware,
wall-clock time, candidate scores, or the number of winners reported. Lease
expiry and reassignment do not create new rewards: Credit belongs to the job,
not an assignment generation, request, or submission retry.

## How trust affects credit

Trusted status is granted by an administrator and captured with the job when
it is assigned. A client cannot claim trusted status. Reliability is an earned
score, not the trusted flag. Add one Reliability point only after the result
passes individual validation and the final range decision accepts it. A result
that is still awaiting comparison or administrator review gets no positive
point yet. If the final three-way check identifies a result as inconsistent,
do not grant it a positive point; subtract 10 Reliability points immediately.
A result that fails its own individual validation loses one Reliability point.
Trusted status selects the assurance path, as specified in [Proposal 026](026-account-roles-and-trusted-contributors.md)
and [Proposal 029](029-candidate-range-validation-state-machine.md):

- A trusted primary that passes individual validation and required winner
  checks can be accepted without a routine replay. Once accepted, it earns 1
  Search Credit and 1 Reliability point.
- An untrusted primary creates an independent replay. If both results pass and
  agree, each accepted job earns its 1 Credit and 1 Reliability point after
  the agreement is established: one Search Credit and one Validation Credit.
- If a trusted and untrusted valid result disagree, accept the trusted result
  under Proposal 029's trusted-result rule. The trusted job earns 1 Credit and
  1 Reliability point; the discrepant untrusted job earns no Credit or
  positive Reliability and receives the applicable Reliability penalty and
  negative outcome.
- If a verifier was already active when a trusted result was accepted, let it
  finish under Q7. A valid matching result earns 1 Validation Credit and 1
  Reliability point once its corroboration is confirmed. A discrepant result
  earns no Credit or positive Reliability, receives the applicable Reliability
  penalty, and cannot reopen the range.
- If two untrusted valid results disagree, award 1 Credit to each of the two
  matching, accepted jobs after a two-of-three decision. The outlier earns
  no Credit or positive Reliability and loses 10 Reliability points for
  inconsistency, even if the trusted-result rule selects its answer. Each
  matching account receives the separate +1 agreement Reliability bonus
  specified in Proposal 029. An indecisive range earns no Credit while it
  awaits review; if an administrator selects a passing result, only that
  selected job earns its role's 1 Credit and 1 Reliability point.
- Individually invalid, expired without submission, rejected, or otherwise
  unselected jobs earn no Contribution Credit or positive Reliability point.
  Reliability penalties for invalid or inconsistent results still apply.

Trust therefore changes the number of jobs normally needed for assurance, not
the per-job rate. A trusted path may produce less total Credit for a range
because it requires less duplicated work; no hypothetical replay Credit is
awarded for work that was never assigned and completed.

## Applying credit safely

1. Passing individual validation does not yet change Reliability. Once the
   final range decision accepts the job, apply its +1 Credit and +1 Reliability
   after required winner checks and dependent ingestion are complete. Apply a
   -1 penalty when individual validation fails and a -10 penalty when a
   three-way check identifies an inconsistent result; neither penalty is
   offset by an unearned positive point.
2. In retry-safe transactions, record each finalized per-job Credit and
   Reliability adjustment, then update the account's Search or Validation
   aggregate and Reliability score. Ensure each effect can be applied once
   even if validation and adjudication are retried.
3. Apply the rewards once per accepted job, including both accepted jobs when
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
candidate range. Equal weights avoid making trusted status or role selection a
pay-rate multiplier and implement Proposal 029 Q4's decision to credit every
accepted job once. Search versus Validation remains visible as a category.
Reliability tracks accepted validated results and the separate penalties for
invalid or inconsistent results. Do not award a positive point while a result
is still awaiting comparison or review.

Keep this as a fixed, versioned starting policy. Revisit the weights only if
the assigned unit changes or benchmark data shows that roles perform
materially different amounts of server-defined work. If weights change, new
assignments use the new version; existing assignments keep the version
recorded at creation.

## Acceptance criteria

- Every successful fully validated job included in the final accepted decision
  earns exactly 1 Credit and 1 Reliability point after that decision is final.
  No positive Reliability point is granted before adjudication; a three-way
  outlier receives the 10-point penalty without a positive point.
- An unsubmitted expiry, an invalid result, a rejected result, an outlier, and
  a result still under review receive no Contribution Credit.
- Trusted status changes the assurance path but never the rewards assigned to
  a successful fully validated job. It remains distinct from earned Reliability.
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

Accept or revise the starting policy: **each successful fully validated job
included in the final accepted decision earns 1 Credit (Search for primary;
Validation for replay or tie-break) and 1 Reliability point after the decision
is final. Trusted status changes assurance only, with no reward multiplier.**
