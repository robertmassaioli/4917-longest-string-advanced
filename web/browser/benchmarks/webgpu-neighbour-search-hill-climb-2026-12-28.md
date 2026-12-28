# WebGPU neighbour search hill climb, 2026-12-28

Baseline `e469c15`, branch `hill-climb/20261228-webgpu-neighbour-search`. All candidates live side by side in
`web/browser/experiments/neighbour-search`, so one worktree is enough.

- **Question:** does the CPU search's idea, running shared program beginnings once, also pay off on the GPU?
- **Target:** at least 2x the current shader's speed, measured by total time over the campaign places.
- **Evaluator:** `evaluate.mjs`, 32 random places of 2^25 programs each, three repeats, taking turns with the
  current shader. Both sides include reading totals back.
- **Guardrails:** pruned, halted, looping and error counts, and the best score for each length, must match the
  current shader at every place. No unfinished programs. No place more than 5% slower. GPU buffers of 128 MB or less.
- **Confirmation:** the 32 held-out places, then a complete range (`ac4dfb4`) with its winners.
- **Budget:** three rounds of about three candidates; stop after two rounds without a gain.
- **Machine:** Apple M4 Pro, 20 GPU cores, mains power, other apps running.

## Result

**The idea pays off: about 3.2x the current shader.** The target of 2x is met. This report covers
the experiment. The version volunteers run, and its own figures, are in
[proposal 055](../../../ai-planning/055-neighbour-search-on-webgpu.md).

| Test | Today | Tree search | Gain | Totals and best scores |
|---|---:|---:|---:|---|
| Campaign places, 32 (earlier build, before the split fallback and repeated proof) | 232M/s | 1,023M/s | 4.41x | all match |
| Held-out places, 32 (used to pick the repeated proof) | 186M/s | 628M/s | 3.38x | all match |
| **Fresh places, 64, run once at the end** | 184M/s | 589M/s | **3.20x** | all match |
| **Complete range `ac4dfb4`, 2^36 programs, with winners** | 220.6 s | 69.5 s | **3.18x** | all match, same winner |

Gains are ratios of total time, so slow places count for more. The median of the 64 fresh places is 7.21x and the
lowest is 1.25x. The complete range's "today" time is from the day before, on the same Mac.

## How it works

1. A block of 2^20 neighbours starts as one item with five undecided cells. Sixteen blocks run together.
2. An item runs until it halts, loops, reads an undecided cell, or uses up its steps.
3. Items that read an undecided cell go in one queue, and the next wave runs their 16 children.
4. Items that run out of steps go in another, so long programs are grouped with each other. The limit starts at 64
   steps and grows fourfold each wave. The loop detector restarts each time, which is exact because the limit grows.
5. Children and regrouped items are first tested with the CPU search's "never halts" proof.
6. If a queue overflows, the group stops and is run again as two halves. One block always fits.
7. A pass returns counts and the best score for each length. Only a group that could change the winner list is searched
   again with today's shader. In the complete range that was 29 of 4,096 groups and 2.7 s.

GPU queues take 128 MB; today's search uses about 28 MB in all. The longest submission
in the complete range was 66 ms, but at a hard fresh place it was 222 ms.

## Found in review

The first version worked out the shortest possible program length once for the whole range. For a prefix ending in `0`
that made almost every group look as if it could hold a new winner, so each was searched twice. Over the first 32
groups of `ac4dfb0`, all 32 were repeated and it took 3.1 s against 2.3 s today. Working it out for each group brought
that to 18 repeats and 1.8 s, and the complete range then needed 27 repeats of 4,096 and took 58.0 s. Its totals add
up, but today's search was not run on all of it.

The first 32 groups of `ac4dfb0`, `9b38e10`, `18ae41f` and `ac4dfb4` give the same totals, winners and tie counts as
the product's search. Repeats are common at the start of a range, before a good winner is known, so these short runs
understate the gain.

Two safeguards were added at the same time: every group's counts must add up to its size, and a saved output is capped
so a looping program that prints a lot cannot damage the fields beside it. All final figures are from after these fixes.

## Simulated first

A step count on the CPU (48 random blocks of 2^20, lockstep groups of 32) separated the two ideas involved:

| Search | Less lockstep work |
|---|---:|
| Regrouping long programs only | 1.89x |
| Neighbours and regrouping | 3.77x |
| Neighbours, regrouping and the proof | 6.61x |

Regrouping alone was not built on the GPU.

## Rounds

Campaign places. Each round's gains come from the runs made in that round.

| Round | Candidate | Gain | Verdict |
|---|---|---:|---|
| 1 | Neighbours and regrouping, no proof | 1.39x | superseded |
| 1 | With the proof | 2.38x | **accepted** |
| 1 | Step limit 16 / 64 / 1024 (32 above) | 2.25x / 2.48x / 2.02x | 64 accepted |
| 2 | 2 / 4 blocks at once | 3.00x / 3.55x | superseded |
| 2 | 8 / 16 blocks, limit 64 | 3.98x / 4.21x | **16 accepted** |
| 2 | 16 blocks, limit 128 | 3.98x | rejected |
| 3 | One / two saved states (three today) | 3.35x / 4.09x, against 4.16x | rejected |
| 3 | No branches / two steps a pass | 4.37x / 4.35x, against 4.16x | **both accepted** |
| 3 | Both, limits growing 4x / 8x | 4.60x / 4.57x, against 4.27x | **4x accepted** |
| 3 | Four saved states | 4.48x, against 4.60x | rejected |
| 3 | Repeat the proof when regrouping | 4.69x; 3.38x against 3.15x held out | **accepted** |

Some early runs with 8 to 32 blocks looked up to 10x faster. Their queues had overflowed and dropped work; the totals
check caught it and those figures were discarded.

## Not covered

- Only this Mac's GPU.
- Making tie-heavy ranges faster. At the start of `18ae41f` most groups are searched twice, and it took 16.1 s against
  15.2 s today. Taking winners straight from the tree would avoid that.
- Slower GPUs. A 222 ms submission here could freeze the screen for a second or more on a much slower GPU, or make the
  driver reset. A product version needs smaller groups on slow GPUs, or groups that adapt.
- Partial or unaligned ranges, pausing, cancelling, progress reports and losing the GPU.
- The step limit on waves (24) has never been reached; the product would need today's shader as a fallback.
- Metal. The same idea should apply, but nothing was tried.

## Reproducing

The experiment's own code, including rejected variants, is at commits `1564eb1` and `85e23a3`. `evaluate.mjs` now
compares the product's search with and without this one:

    node experiments/neighbour-search/evaluate.mjs --blocks=512
    node experiments/neighbour-search/evaluate.mjs --range=ac4dfb4
