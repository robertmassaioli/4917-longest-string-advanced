# 051: Condense the search implementations and speed up browser CPU runs

## Open questions

### Q1. How should programs that can never print be counted?

**Why it matters:** The browser and GPU searches count a program with no OUTPUT
or STORE digit as "pruned" without running it. The native CPU search,
`RangeSearch`, runs it and counts it as halted or cycled. Once the browser uses
`RangeSearch`, one rule has to win.

**Worked example:** Two volunteers search the same range, one on WebGPU and one
on CPU. Both find the same winners, but one reports pruned programs and the
other reports none, so the results look different when nothing is wrong.

**Options:**

- **A — `RangeSearch` skips and counts them too:** every search reports the same
  totals. In the test below this cost 2% to 13% of CPU speed where no program
  could be skipped, and was faster on two ranges where some could.
- **B — Nobody counts pruned:** simplest totals, but the WebGPU and Metal
  programs must change, and they gain speed from skipping.
- **C — Leave the difference:** no work, but totals keep depending on the device.

**Recommendation: A — skip and count them.** Totals then mean the same thing on
every device. The cost is small next to the overall gain.

**Decision (Robert, 2026-12-26): A accepted.**

### Q2. Should winners shorter than 7 digits be recorded?

**Why it matters:** The browser searches record any score for programs shorter
than 7 digits. `RangeSearch` and the Metal range search ignore them. A
length-16 range contains such a program only when its prefix ends in 0, and
then only one of them.

**Worked example:** The range with prefix `8 1 0 0 0 0 0` contains the length-2
program `8 1`. A browser reports it as a winner; the native app does not.

**Options:**

- **A — Record them everywhere:** change `RangeSearch`, its checkpoint check and
  the Metal range search to the browser's rule. The server's own rule in
  `generalized-candidate-family.ts` already matches it.
- **B — Record them nowhere:** change the browser and server instead. The best
  short programs are already known.

**Recommendation: A — record them everywhere.** Browser results stay as they
are, and three of the five places already agree. The cost is a small change to
the native app.

**Decision (Robert, 2026-12-26): A accepted.**

### Q3. Which command-line searches should stay?

**Why it matters:** `4917-cpp search` has four implementations and six modes,
about 520 lines, that all give the same answer.

**Worked example:** Fixing how winners are counted means making the same change
in four functions, and the tests must run all of them to prove they agree.

**Options:**

- **A — Keep the default and `--no-generalize`:** remove `--generalize`,
  `--generalize-cursor` and its two trigger modes.
- **B — Keep all of them:** they stay available as experiments.

**Recommendation: A — keep two.** Every mode that would go is slower than both
that stay (see the table below). `--no-generalize` checks every program, so it
is the reference for the default and for Metal. `--cursor-trigger-repeat` is
another name for the default and can go too.

**Decision (Robert, 2026-12-26): A accepted.**

### Q4. Should the batch search functions go?

**Why it matters:** The app no longer calls `i4917_search_range` or
`i4917_search_ids`. They are limited to length 6 and to 32-bit IDs, so they
cannot run volunteer work. Proposal 050 kept them in case they could speed up
CPU runs, but `RangeSearch` does that better.

**Worked example:** Someone looking for the browser's CPU search finds two
functions in the WASM file that look like it and are not used.

**Options:**

- **A — Remove both:** about 125 lines, their C tests, and one browser test that
  no command runs.
- **B — Keep `i4917_search_ids`:** it can check an arbitrary list of programs,
  but nothing needs that today.

**Recommendation: A — remove both.** The C tests that compare them with single
evaluations are replaced by the same comparison for `RangeSearch`.

**Decision (Robert, 2026-12-26): A accepted.**

**Status:** Implemented  
**Created:** 2026-12-26

## Goal

Go from twelve search implementations to seven, and make volunteering with only
a CPU practical. Winners must not change.

## Result

All five stages are done. Seven searches remain.

One whole range of 2^36 programs in Chromium on an Apple M4 Pro:

| Prefix | CPU workers | Time | Programs a second |
| --- | --- | --- | --- |
| `deadbee` | 8 | 13.6 minutes | 84 million |
| `9b38e1f` | 1 | 102 minutes | 11.2 million |

The WebGPU search gave the same winners and the same four counts for both
ranges.

Other tests ran on the same Mac during part of the one-core run. Speed varies
within a range: a sample of `9b38e1f` ran at 46 million programs a second, about
four times the average for the whole range. "Risks" covers what that means for
planning.

- **Faster than the test below:** building the WASM module with optimisation
  across files, and removing access tracking from the plain search loop, made
  short samples up to about twice as fast as the first working version. The
  command-line search is about 25% faster too.
- **Saved native work still loads:** the checkpoint version is unchanged. A range
  that was part-way through in the native app during the upgrade can report a
  mix of old and new halted and pruned counts, and can miss its one program
  shorter than 7 digits.
- **Very long tie lists:** a range has up to 2^36 programs, and all of them can
  tie. The server's screening keeps back ranges whose last nine digits are never
  read, which covers the worst case. If another range still fills the browser's
  memory, the run fails with an error and sends nothing.
- **Pausing still restarts a range:** pausing, or hiding the tab, drops the range
  in progress, and resuming starts it from the beginning. That is unchanged, but
  costs more on a slow device. `RangeSearch` can save its progress, so the
  browser could keep it in a later change.

## What existed before

A "search" here is separate code that goes through many programs and keeps the
best scores.

| Where | Searches | Used for | Plan |
| --- | --- | --- | --- |
| C++ command line | 4 | Every program of one length | Keep 2 (Q3) |
| C++ `RangeSearch` | 1 | Native app, CPU | **Keep**, and use it in the browser |
| C++ batch functions | 2 | Tests only | Remove (Q4) |
| Metal | 2 | Metal command line; native app, GPU | **Keep** |
| Browser WebGPU | 1 | Volunteer runs | **Keep** |
| Browser CPU, in JavaScript | 1 | Volunteer runs | **Replace** with `RangeSearch` |
| C `backtracking_search.c` | 1 | Experiment | **Keep**, by Q5 of [proposal 050](050-condense-processor-and-solver-implementations.md) |

## Why browser CPU runs are slow

`solveAssignedUnitCpu` does not use the fast C++ search loop. For each program,
JavaScript converts the ID to digits, creates a pausable evaluator that
remembers every state it visits, runs it, reads the result and frees it.

`RangeSearch` stays inside C++ for thousands of programs at a time and uses the
fast loop. It can already pause, resume and save its progress.

## Speed test

`RangeSearch` was compiled to WASM unchanged, and again with the skip from Q1.
Both ran in a module worker in Chromium on an Apple M4 Pro, against today's
worker. This was a throwaway build; nothing in the product has changed.

One core, programs a second, at six places:

| Prefix and offset | Today | `RangeSearch` | With the Q1 skip |
| --- | --- | --- | --- |
| `deadbee`, 0 | 19,205 | 13,191,121 | 12,854,286 |
| `deadbee`, 40 billion | 19,117 | 12,442,845 | 12,193,041 |
| `3f8a1c4`, 4.9 billion | 15,366 | 3,699,507 | 3,562,429 |
| `18fe424`, 5 billion | 16,885 | 5,915,606 | 5,825,890 |
| `9b38e1f`, 20 billion | 19,650 | 40,634,624 | 35,449,637 |
| `7c5a90b`, 60 billion | 19,975 | 60,862,609 | 55,722,952 |
| **Same number of programs from each** | **18,202** | **9,425,563** | **9,114,123** |

- **Results:** on 60,000 programs at each place, the winners matched today's
  worker exactly. With the skip, all four outcome counts matched too.
- **Skipped programs:** none of those programs could be skipped, so prefixes
  `1234567` and `3e1f5a9` were also checked, where today's worker skipped 25,766
  and 1,123 of 60,000. Winners and all four counts matched there as well.
- **Short winners:** the only mismatch was on prefix `8100000`, because of the
  difference in Q2.
- **Speed:** about 500 times faster overall, and at least 230 times at each
  place.
- **Eight workers**, splitting a whole range as a real run does, reached 86, 494
  and 191 million a second on `deadbee`, `3f8a1c4` and `9b38e1f`.
- **Stopping:** the slowest batch of 2,000 programs took 3 ms, so a worker can
  respond to pause and cancel promptly.

What that means for one range of 2^36 programs, against the 12-hour limit:

| | Today | With `RangeSearch` |
| --- | --- | --- |
| One core | About 44 days | About 2 hours; 5.4 at the slowest place measured |
| Eight workers | About 5 days | About 2 to 13 minutes |

These are estimates from samples of a few seconds. Speed varied about 16 times
between places, so a full range has to be timed before relying on them. Slower
computers will take longer.

### Command-line modes

Seconds to search every program, on the same Mac:

| Mode | Length 6 | Length 7 | Plan |
| --- | --- | --- | --- |
| Default (repeat trigger) | 0.27 | 4.53 | Keep |
| `--no-generalize` | 0.31 | 5.43 | Keep |
| `--cursor-trigger-break-even` | 0.45 | 7.14 | Remove |
| `--generalize-cursor` | 0.47 | 7.43 | Remove |
| `--cursor-trigger-early-stop` | 0.48 | Not run | Remove |
| `--generalize` | 0.49 | 7.56 | Remove |

## Plan

Each stage is its own commit and leaves every test passing.

1. **Agree the counting rules.** Apply Q1 and Q2 to `RangeSearch` and the Metal
   range search. Add a test that the CPU and Metal range searches give the same
   winners and all four counts, on ranges that include skipped programs.
2. **Use `RangeSearch` in the browser.** Add a small C interface to the WASM
   build: create, advance, read progress and winners, free. IDs pass as two
   32-bit halves, because JavaScript numbers cannot hold them exactly.
   `solveAssignedUnitCpu` becomes a loop that advances one batch, reports
   progress and checks for pause or cancel. Batches should be sized by time so
   slower devices also stay responsive.
3. **Check the speed test and planner.** The speed test uses the same worker, so
   it will measure the new speed. Bump its saved-result key, because old CPU
   results would still say CPU-only devices are too slow. Time one full range
   on one core and on eight.
4. **Remove the extra command-line searches** (Q3), and update
   `explainers/length-7-first-ten-evaluated.md`, which tells readers to use
   `--generalize-cursor`.
5. **Remove the batch functions** (Q4).

The pausable evaluator stays. The server uses it to check winners, and the home
page's "Evaluate one candidate" diagnostic uses it too.

## Checks

- Browser CPU against browser WebGPU and the native range search, on the same
  ranges: identical winners and counts.
- Ranges at the edges: a prefix ending in 0, the first and last prefixes, and
  one-program ranges.
- Pause, resume, cancel and lease expiry during a CPU run.
- All C++, Haskell, server, browser, Playwright, GPU and native app tests.

## Risks

- **Work already in progress:** the WASM file changes, so servers must run
  `bun run build:runtime` in `web/local`, as for any evaluator change.
- **Speed varies by range:** the speed test measures only the start of
  `deadbee`, at about 12.8 million programs a second on one core. The two whole
  ranges averaged 11.2 million on one core and 10.5 million for each of eight
  workers, so the planner's estimate was within about 20% on both. That is only
  two ranges on one Mac. A range that ran throughout at the slowest place
  measured, about 28% of the speed test's place, would take 3.6 times as long
  as planned. The planner allows half the lease, which covers only twice as
  long, so a slow device could still run out of time on such a range.

## Out of scope

- Using the default command-line search's shortcut in range searches. It could
  make them faster again, but is a separate change.
- WASM SIMD.
- Changing the WebGPU search or merging the two Metal searches.
