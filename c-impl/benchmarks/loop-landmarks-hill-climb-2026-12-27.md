# Loop landmarks hill climb, 2026-12-27

Baseline `8c351ad`, branch `claude/loop-landmarks`. Measured on an Apple M4 Pro Mac while other work was running,
so only ratios between searches run in turn are meaningful.

## The idea

A program can only loop by jumping back or wrapping past cell 15. The proposal was to save the state at the first
visit to each looping instruction, up to 10, and compare only on returning there.

**As stated it misses 23.76% of loops.** The first visit is often in the lead-in, before the loop proper, so that exact
state never comes back. Two changes make it exact:

1. Compare and save only when the next address is not ahead of the current one. Every loop contains such a step.
2. Refresh the saved state after 1, 2, 4, ... of those steps (Brent's method), so one is eventually saved inside the
   loop. Keeping a few older states as well finds many loops sooner.

A match is always the whole state: memory, R0, R1 and address. A match therefore proves a loop.

## Step counts

1,196,079 random programs. The last column is the average over groups of 32 of the slowest program in the group,
which is what matters on a GPU.

| Detector | Steps | Comparisons | Loops missed | Slowest of 32 |
|---|---|---|---|---|
| First repeat (the limit) | 35.2 | - | 0 | 109.2 |
| Floyd (GPU searches) | 87.1 | 29.1 | 0 | 292.3 |
| Brent, every step (plain CPU search) | 62.0 | 61.6 | 0 | 216.8 |
| 10 first visits, never refreshed | 573.1 | 110.4 | 23.76% | 1868.9 |
| One landmark, refreshed | 56.7 | 9.3 | 0 | 198.0 |
| Table of 10, with one landmark behind it | 47.6 | 7.6 | 0 | 179.9 |
| Table of 64, with one landmark behind it | 38.5 | 6.1 | 0 | 132.3 |

## Plain CPU search

Blocks of 2^20 programs, four threads. The control is the new loop checking every step, so the first 1.2x or so comes
from the rewritten loop and not from landmarks. Columns are seeds 777 (90 blocks), 99 (60) and 31337 (40).

| Search | 777 | 99 | 31337 | Slowest block |
|---|---|---|---|---|
| Today | 1.00x | 1.00x | 1.00x | |
| Control | 1.21x | 1.17x | 1.23x | 1.00x |
| One landmark | 1.50x | 1.40x | 1.56x | 1.09x |
| 10 landmarks by address, refreshed | 1.52x | 1.44x | 1.56x | 1.07x |
| Table of 64 | 1.90x | 1.66x | 1.94x | 1.05x |
| Table of 256 | 2.03x | 2.10x | 2.06x | 1.12x |
| **Table of 1024** | **2.07x** | **2.19x** | **2.09x** | **1.12x** |

Round 1 also tried 4 landmarks by address (1.48-1.56x), a table of 10 (1.38-1.45x) and a table of 16 (1.50-1.58x).
Totals and winner lists matched in every block. The first version of the by-address search had a bug that stopped it
finishing; it was fixed before any timing was recorded.

## Tree search

It already remembers states, so there is little left. Four threads, seed 777, 128 blocks of 2^20, run twice, then 16
blocks of 2^24 with seed 31337. Gains are over the version with 64 entries.

| Change | 2^20 blocks | 2^24 blocks |
|---|---|---|
| 256 entries | 1.03x, 1.00x | not run |
| **1024 entries** | **1.04x, 1.06x** | **1.06x** |
| Compare only at backward steps before switching to blocks | 1.00x, 1.01x | not run |

No mismatches. Native only; not measured in WASM.

## WebGPU

Search pass only, on the real GPU, median of five interleaved repeats over 60 batches of 2^20. Each variant's result
for every candidate was compared with the current shader's, with no differences.

| Variant | Gain over Floyd |
|---|---|
| Brent, every step / 2 steps / 3 steps | 0.95x / 1.05x / 0.52x |
| Table of 8 / 16 / 64 | 0.88x / 0.82x / 0.86x |
| One landmark | 1.16x |
| One landmark without branches | 1.05x |
| One landmark, refreshed at 1, 3, 9, ... | 1.14x |
| One landmark plus the last one passed | 1.06x |
| One landmark, two steps a loop | 1.17x |
| Two / three / four / six saved states | 1.41x / 1.45x / 1.42x / 1.35x |
| Two saved states, two steps a loop | 1.43x |
| **Three saved states, two steps a loop** | **1.48x** |

The winner on other inputs, three repeats each: 1.46x on 200 new random batches, and 1.48x, 1.40x, 1.60x, 1.39x and
1.40x on random batches from ranges `deadbee`, `9b38e1f`, `18fe424`, `6473f16` and `3f8a1c4`.

Tables cut the steps most but are slower here, probably because each GPU lane has to index its own array.

## Metal

The assigned-range mode with the same change: three saved states, two steps a loop. Whole search including the CPU
work on results, three interleaved repeats, starting at suffix 20,000,000,000.

| Range | Programs | Today | New | Gain |
|---|---|---|---|---|
| `deadbee` | 2^28 | 205-208M/s | 304-314M/s | 1.48-1.51x |
| `9b38e1f` | 2^28 | 738-754M/s | 808-922M/s | 1.09-1.23x |
| `18fe424` | 2^26 | 100-101M/s | 161M/s | 1.59-1.61x |
| `6473f16` | 2^26 | 107-108M/s | 113M/s | 1.05-1.06x |

Totals and winners matched every time. Only one version was tried, and the other Metal modes were not changed.

## Decision

- **WebGPU:** adopt three saved states, two steps a loop.
- **Metal assigned ranges:** adopt the same change.
- **Plain CPU search:** adopt the table of 1024 if this search still matters once the tree search is in use.
- **Tree search:** the 1024-entry table is a small gain for a two-line change. Measure WASM first.

Stopped after the agreed three rounds.

## Not tested

- Only this Mac's GPU. Other GPUs may respond differently to the extra saved states.
- The product's own test suites with these changes, and complete ranges.
- WebGPU end to end, including the passes after the search.
- The WebGPU variants drop the `PROFILE_FLOYD_ROUNDS` measurement, which `evaluator-worker.js` can switch on. Adopting
  one means replacing or removing it.
