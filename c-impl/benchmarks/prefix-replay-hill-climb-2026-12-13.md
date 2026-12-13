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
- **Landing target:** this campaign branch only. Do not merge to local `main`.
  The user explicitly requested that the campaign branch be pushed.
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

Sol inspected the prefix task generation, replay, and terminal accounting.
The recommendations emphasize work that can be proven unnecessary:

| Candidate | Change and expected work avoided | Correctness risk / guardrail |
|---|---|---|
| R1-C1 lazy conditional operands | For JMPZ/JMPNZ whose condition is false, advance past the operand without resolving its value. The current `next_unresolved_read` resolves operand memory before checking whether the jump is taken, which can create as many as 16 value branches that cannot affect the transition. | Preserve read order for taken branches, PC/operand bounds, and runtime STORE semantics. Differentially check all fields for lengths 1–9. |
| R1-C2 final-decision sibling prune | If the requested cell is the last unassigned original nibble and existing assignments contain none of OUTPUT/STORE (8, 11, 12), add the 13 excluded values directly to `statically_pruned` and launch only values 8, 11, and 12. This skips those siblings' interpreter, cycle, and terminal-family work. | The predicate must inspect original assignments, not STORE-mutated runtime memory. Verify exact static-pruned totals and aggregate parity; test final decisions both with and without an existing OUTPUT/STORE. |
| R1-C3 defer Brent until PC descent | Skip Brent equality comparisons while successive program counters strictly increase. A full machine state cannot repeat along a strictly increasing PC sequence; every cycle must eventually include an equal or descending PC edge. The baseline performs 250.323B cycle comparisons. | Initialize the detector correctly on self-jumps, backward jumps, and modulo-16 fall-through; preserve overflow replay from the original branch start. Compare exact termination and aggregate results, including wrapped PC and self-modifying loops. |

The first candidate tests removing a whole source of forks. The second and
third test independent ways to avoid work on paths that remain; each branch
changes only its separate candidate source and result file.

The popcount-based depth/free-cell calculation (22.434B terminal families)
is also a lower-risk later-round idea. Sol ranked the three above higher for
work removed per execution and expected impact.

## Round 1 results

All candidates used the same 12-worker length-9 evaluator and shared serialized
runner. The baseline median was 117.877822 s. Each candidate preserved the
canonical semantic fields for lengths 1–9; each also passed Release CTest 7/7.

| Candidate | Change | Length-9 runs (s) | Median | Change vs baseline | Result |
|---|---|---:|---:|---:|---|
| R1-C1 lazy conditional operands (`fe422f4`) | Skip resolving a JMPZ/JMPNZ operand when its condition makes the branch untaken. Resolve the cell later if execution reaches it by another read or store. | 89.490, 92.271, 90.485 | **90.485 s** | **23.2% faster** | Meets target; current fastest median. Focused cases cover taken/untaken branches and later STORE/read behavior. |
| R1-C2 final-decision sibling prune (`55f9f41`) | At the last unresolved original nibble, skip values 0–7, 9–10, and 13–15 when no assigned original value can make them relevant; account for them as statically pruned. | 90.780, 90.730, 90.110 | **90.730 s** | **23.0% faster** | Meets target. Eligibility cases and exact aggregate accounting passed. |
| R1-C3 deferred Brent (`913deaf`) | Defer cycle comparisons while PC strictly increases; begin detection at PC descent. | 117.920 | **117.920 s** | **0.04% slower** | Reject; the 8.36% reduction in comparisons did not reduce runtime. |

The first two candidates both clear the 2% campaign target by a wide margin.
Their medians differ by only 0.27%, and their observed ranges overlap, so the
Round 1 runs did not establish that one was faster than the other. The
lazy-operand candidate had the lowest median in that round. At the user's
request, a follow-up combined candidate was tested; results are in Round 2.

The standalone candidate sources and raw evidence are committed alongside this
report: [`prefix_r1_lazy_jump.c`](../experiments/backtracking-parallel/prefix_r1_lazy_jump.c)
and [`r1_lazy_jump_12worker.json`](../experiments/backtracking-parallel/results/r1_lazy_jump_12worker.json);
[`prefix_r1_terminal_prune.c`](../experiments/backtracking-parallel/prefix_r1_terminal_prune.c)
and [`r1_terminal_prune_12worker.json`](../experiments/backtracking-parallel/results/r1_terminal_prune_12worker.json);
[`prefix_r1_deferred_brent.c`](../experiments/backtracking-parallel/prefix_r1_deferred_brent.c)
and [`r1_deferred_brent_12worker.json`](../experiments/backtracking-parallel/results/r1_deferred_brent_12worker.json).

## Round 2: combined winners

Sol confirmed the two changes compose: lazy operand resolution changes when a
missing original nibble is requested, and final-decision pruning runs after
that request while checking the original assignment mask. The combined
candidate regenerates its replay tasks using the combined resolver. Focused
fixtures covered a deferred operand later read by LOAD (13 pruned, 3 halted,
score 0 and expected minimum-score winner), an untaken branch operand later
overwritten by STORE (0 pruned, 16 halted), and taken/untaken JMPZ/JMPNZ cases.
The fixtures passed. Canonical semantic fields match at lengths 1–8; the
length-9 result below matches the canonical 11 fields. Release CTest passed
7/7.

| Candidate | Length-9 wall runs (s) | Median | Comparison |
|---|---:|---:|---|
| Combined lazy operands + final-decision pruning (`b073762`) | 87.36, 77.44, 74.06 | **77.44 s** | **14.42% faster** than the best single-change median (90.485 s). |
| Best single change, lazy operands (`fe422f4`), contemporaneous check | 92.67 | one run | Exact same outcomes and winner; one check, not a new median. All three combined runs were faster. |

Combined output was exhaustive over 68,719,476,736 programs: 54,635,740,788
candidates, 9,788,768,652 statically pruned, 48,603,029,832 halts,
6,032,710,956 cycles, zero errors, best score 678, one winner, and first
winner `[8,8,13,1,14,5,2,6,15]`. The combined candidate made 160,521,520,655
cycle comparisons and 172,582,461,471 transition operations, versus the
lazy-only contemporaneous check's 208,425,789,011 cycle comparisons and
221,881,597,559 transitions. The three combined measurements varied
substantially; even its slowest run (87.36 s) was below the prior lazy-only
range (89.49–92.271 s) and the contemporaneous check (92.67 s).

Raw results are in
[`r2_combined_12worker.json`](../experiments/backtracking-parallel/results/r2_combined_12worker.json).

**Campaign outcome:** combining the two successful changes improved the
length-9 median by a further 14.42% over the best single-change median, with
exact outputs preserved. The combined implementation is the campaign's
fastest candidate; it remains a standalone experimental source pending any
request to integrate it into the regular search implementation.
