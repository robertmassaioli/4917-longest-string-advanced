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
in 2.6 times less time. The browser and the native CPU search both use it, because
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
  1,048,576 were about 20% faster, but one took up to 193 ms on this Mac. A step
  can't be interrupted, so a slow computer would respond badly to pause or cancel.
- **The one-at-a-time evaluator stays.** The command line, Metal and the tests use it.
- **Saved browser speed tests are ignored once.** They hold the old CPU speed, so
  each browser tests again.

## Measurements

All on Robert's Mac. "Total time" compares the same amount of work at every place, so
slow places count for more.

| Test | Total time |
|---|---|
| Browser, shipped code in Chromium, one worker, 20 places | 2.63x faster |
| Native, steps of 65,536, 128 parts of 2^20 programs | 3.80x faster (slowest part 1.17x) |
| Native, steps of 1,048,576, same parts | 4.53x faster (slowest part 1.29x) |

In the browser the slowest place gained 1.23x. The easiest gained thousands of
times, but those were quick already. The native parts had no mismatch in any total
or winner. The browser test measured speed only; the Playwright tests check its
results.

The hill-climb report, `c-impl/benchmarks/cpu-tree-search-hill-climb-2026-12-27.md`,
covers how this version was chosen and what was rejected.

## Not covered

- A whole range has not been timed, nor a slower computer.
- Progress is still lost when a browser CPU run is paused. That is separate work.

## Rollout

The WASM module changes, so a server needs `bun run build:runtime` in `web/local`.
To repeat the comparison, build with `-DI4917_BUILD_BENCHMARKS=ON` and run
`4917-range-search-check`.
