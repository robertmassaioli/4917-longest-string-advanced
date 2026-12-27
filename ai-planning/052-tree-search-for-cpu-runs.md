# 052: Search neighbouring programs together on the CPU

## Open questions

None currently identified. The choices made while building this are listed under
"Decisions", with their reasons.

**Status:** Implemented on `claude/faster-cpu-search`; not yet on `main`.

**Created:** 2026-12-27

## Summary

CPU runs used to try programs one at a time. They now search a block of 65,536
neighbouring programs as a tree, sharing the work the programs have in common.
Results are identical, and on this Mac the browser's CPU search does the same work
in 2.5 times less time. The browser and the native CPU search both use it, because
both call `RangeSearch`. GPU searches are unchanged.

## How it works

The code is `c-impl/src/tree_search.hpp`.

1. **Undecided cells.** A cell has no value until the program first reads it. The
   search then splits 16 ways. Programs that differ only in cells they never read
   are run once.
2. **Never halts.** At a split, the search follows every address the program could
   reach. If none can halt, and none can change a cell that decides where the
   program goes, the whole family loops and need not be run.
3. **Blocks.** Code up to the next conditional jump or store becomes one update:
   `r0' = a*r0 + b*r1 + c`, `r1' = d*r1 + e`, mod 16.
4. **Exact repeats.** Until memory changes, a returning address, R0 and R1 is a
   repeat, so a small bit table finds the loop at once. When memory does change, a
   64-entry table catches most repeats and Brent's method catches the rest.

Each idea has a Lean proof in `formalisation/Formalisation/TreeSearch.lean`. The
proofs cover the ideas, not the C++ itself. Tests link the two by comparing every
total and winner with running each program alone.

## Decisions

- **Checkpoints keep their format.** `advance` takes the largest aligned block that
  fits its budget, so progress is still one number and saved native runs resume.
- **Steps of 65,536 programs, up from 2,048 (browser) and 2,000 (native).** Steps of
  1,048,576 were about 20% faster, but a step can't be interrupted. Most steps of
  65,536 take a few milliseconds, yet the slowest seen took 72 ms on this Mac, so
  bigger ones could make a slow computer unresponsive to pause or cancel.
- **The one-at-a-time evaluator stays.** The command line, Metal and the tests use it.
- **The browser speed test moves from prefix `deadbee` to `dcfffd9`.** CPU speed now
  depends far more on the range. Over 150 random ranges a program took 23.5 ns on
  average, but 5.7 ns where the old test ran, so it would have promised about 4 times
  the real speed. The new place takes 19.4 ns. GPU tests use the same place.
  *Replaced later the same day:* `dcfffd9` was close to average for the CPU but slow
  for WebGPU, so the test could recommend the CPU wrongly. It now visits five places,
  chosen to stand in for 160 random ones. On Robert's Mac the test gave 229 to 231
  million programs a second on WebGPU, against 227 for all 160, and 173 to 177 on
  eight WASM workers, against 170. It averages time per program, not speed, and counts
  only whole rounds of all five places.
- **Saved browser speed tests are ignored once.** They hold the old CPU speed, so
  each browser tests again.

## Measurements

All on Robert's Mac. "Total time" compares the same amount of work at every place, so
slow places count for more.

| Test | Total time |
|---|---|
| Browser, shipped code in Chromium, one worker, 32 random places of 2^22 programs | 2.54x faster (slowest place 1.02x) |
| Native search library, steps of 65,536, 128 parts of 2^20 programs | 3.80x faster (slowest part 1.17x) |
| The same with another seed, 64 parts, one thread | 4.82x faster (slowest part 1.44x) |
| Native search library, steps of 1,048,576, same parts | 4.53x faster (slowest part 1.29x) |

Every total and winner matched in every row. Places are random and leave out ranges
the server would hold back.

From those 150 ranges, one native thread should take about 27 minutes for an average
range, and 1.2 hours or more for the slowest 5%. The slowest was about 2.2 hours.
These are estimates from samples.

The hill-climb report, `c-impl/benchmarks/cpu-tree-search-hill-climb-2026-12-27.md`,
covers how this version was chosen and what was rejected.

## Not covered

- No slow range has been run to the end. One very easy range (`29701e4`) was, and it
  resumed from a checkpoint halfway.
- A slower computer has not been tried.
- Progress is still lost when a browser CPU run is paused. That is separate work.

## Rollout

The WASM module changes, so a server needs `bun run build:runtime` in `web/local`.
To repeat the comparison, build with `-DI4917_BUILD_BENCHMARKS=ON` and run
`4917-range-search-check`.
