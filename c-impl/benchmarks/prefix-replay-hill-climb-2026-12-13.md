# Prefix replay hill-climb — 2026-12-13

## Campaign definition

- **Target:** improve the length-9 exhaustive prefix-replay search by at least
  2% from the 12-worker baseline median of 117.878 s, with exact aggregate
  parity.
- **Evaluator:** three unprofiled process wall-time runs of the length-9
  candidate with exactly 12 pthread workers; median decides. Run every search
  and verification command through the shared serialized runner.
- **Worker count:** `hw.physicalcpu=14`, with 12 workers to leave two CPU slots
  available. macOS schedules threads; this does not pin them to particular
  physical cores.
- **Correctness guardrails:** exact semantic result parity for lengths 1–9;
  zero errors and exhaustive coverage; existing Release CTest passes 7/7.
  Do not change the evaluator, weaken coverage, or drop result accounting.
- **Efficiency focus:** avoid repeated interpreter transitions, redundant
  prefix reconstruction, and unnecessary task creation while keeping task
  memory bounded by a manageable frontier.
- **Budget and stop rule:** up to three rounds with up to three candidates per
  round; stop when the 2% target is met or after two rounds without an accepted
  improvement.
- **Landing target:** this campaign branch only. Do not merge to local `main`
  or push during the campaign.
- **Baseline commit:** `0cb1b69c71df6e71cfefbe4e72bb690692fbdfa7` on
  `codex/backtracking-parallel`.
- **Campaign branch/worktree:**
  `codex/prefix-replay-hill-climb-2026-12-13` at
  `/Users/robertmassaioli/Code/4917-longest-string-advanced.worktrees/prefix-replay-hill-climb`.

## Baseline

The baseline is the committed five-worker prefix replay implementation,
compiled as a temporary 12-worker variant by changing its worker-count
constant and CLI count to 12. It ran on Apple M4 Pro, arm64, macOS 27.2.1,
using Apple Clang 21.0.0 and Release optimization. Three serialized,
unprofiled length-9 runs measured 117.534262, 119.555269, and 117.877822 s;
the median was **117.877822 s**. Static partitioning at 12 workers measured a
170.144509 s median on the same length-9 problem.

The prefix result was exhaustive over 68,719,476,736 programs, with
54,635,740,788 candidates, 9,788,768,652 statically pruned, 48,603,029,832
halts, 6,032,710,956 cycles, zero errors, best score 678, one winner, and
first winner `[8,8,13,1,14,5,2,6,15]`. The raw baseline comparison is in
[`../experiments/backtracking-parallel/results/length9-core-scaling-2026-12-13.json`](../experiments/backtracking-parallel/results/length9-core-scaling-2026-12-13.json).

## Idea board

Sol's investigation and candidate hypotheses will be recorded here before the
candidate worktrees are created.
