# 034: Contribution credit allocation and trusted work

**Status:** Proposed  
**Created:** 2026-12-10

## Summary

Define a simple, server-assigned starting credit for each successfully fully
validated candidate-range job. Every such job increases both Contribution
Credit and account Reliability. Keep the earned Reliability score separate
from administrator-assigned trusted status: the score changes with validated
work, while trusted status is an administrator-controlled assurance setting.
Trusted status changes how much independent checking is required; it does not
multiply or discount either reward.

In this proposal, a **successful fully validated job** is one whose result
passes individual validation and is included in the final accepted range
decision. It receives 1 Credit and the +1 Reliability point earned for its
successful individual validation. A result can pass individual validation
and later be identified as an inconsistent outlier; it earns the individual
validation Reliability point, receives the three-way penalty, and earns no
Credit because it is not part of the accepted decision.

**Recommendation:** Award **1 Credit** for each successful fully validated
full candidate-range job, whether it is the primary search, replay, or
tie-break. Its successful individual validation also adds **1 Reliability
point**, exactly once. Credit is applied after the range decision accepts that
job's result and required winner checks are complete. This equal starting
weight matches the current assignment model: each role processes the same
full nine-nibble range.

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
score, not the trusted flag: every successful individual validation adds one
Reliability point, even if a later cross-check identifies that result as an
inconsistent outlier. A three-way inconsistency then subtracts 10 additional
Reliability points immediately. A result that fails its own individual
validation loses one Reliability point. Trusted status selects the assurance
path, as specified in [Proposal 026](026-account-roles-and-trusted-contributors.md)
and [Proposal 029](029-candidate-range-validation-state-machine.md):

- A trusted primary that passes individual validation and required winner
  checks can be accepted without a routine replay. It earns 1 Search Credit
  and 1 Reliability point.
- An untrusted primary creates an independent replay. If both results pass and
  agree, each accepted job earns its 1 Credit and 1 Reliability point: one
  Search Credit and one Validation Credit.
- If a trusted and untrusted valid result disagree, accept the trusted result
  under Proposal 029's trusted-result rule. The trusted job earns 1 Credit and
  1 Reliability point; the discrepant untrusted job earns no Credit and
  receives the applicable Reliability adjustment and negative outcome.
- If a verifier was already active when a trusted result was accepted, let it
  finish under Q7. A valid matching result earns 1 Validation Credit and 1
  Reliability point as corroboration. A discrepant result earns no Credit,
  receives the applicable Reliability adjustment, and cannot reopen the range.
- If two untrusted valid results disagree, award 1 Credit to each of the two
  matching, accepted jobs after a two-of-three decision. The outlier earns
  none and loses 10 additional Reliability points for inconsistency. An
  indecisive range earns no Credit while it awaits review; if an administrator
  selects a passing result, only that selected job earns its role's 1 Credit
  and 1 Reliability point.
- Individually invalid, expired without submission, rejected, or otherwise
  unselected jobs earn no Contribution Credit. Reliability changes follow the
  individual-validation and inconsistency rules above, regardless of Credit.

Trust therefore changes the number of jobs normally needed for assurance, not
the per-job rate. A trusted path may produce less total Credit for a range
because it requires less duplicated work; no hypothetical replay Credit is
awarded for work that was never assigned and completed.

## Applying credit safely

1. Passing individual validation earns +1 Reliability exactly once. If the
   job is included in the final accepted range decision, apply its +1 Credit
   after required winner checks and dependent ingestion are complete. Apply
   invalidity and inconsistency penalties at their defined adjudication
   points; the successful-validation reward and inconsistency penalty can both
   apply to an outlier identified by the three-way check.
2. In retry-safe transactions, record the per-job successful-validation
   Reliability adjustment and credited amount, then update the account's
   Search or Validation aggregate and Reliability score. Ensure each effect
   can be applied once even if validation and adjudication are retried.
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
Reliability tracks successful individual validation and the separate penalties
for invalid or inconsistent results.

Keep this as a fixed, versioned starting policy. Revisit the weights only if
the assigned unit changes or benchmark data shows that roles perform
materially different amounts of server-defined work. If weights change, new
assignments use the new version; existing assignments keep the version
recorded at creation.

## Acceptance criteria

- Every successful fully validated job included in the final accepted decision
  earns exactly 1 Credit and has exactly 1 successful-validation Reliability
  point applied. A three-way inconsistency also applies its separate
  10-point penalty.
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
Validation for replay or tie-break), and its successful individual validation
adds 1 Reliability point. Trusted status changes assurance only, with no
reward multiplier.**
