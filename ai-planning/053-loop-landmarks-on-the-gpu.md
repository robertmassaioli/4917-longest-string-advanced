# 053: Find loops at the jumps that make them

## Open questions

None currently identified.

**Status:** Implemented on `claude/faster-cpu-search`; not yet on `main`.

**Created:** 2026-12-27

## Summary

The GPU searches spotted loops with Floyd's method: two copies of each program, one
running at twice the speed, so three steps for each check. Robert suggested saving the
program's state at looping instructions instead, since a loop must pass them again. An
improved version of that now runs in the WebGPU search and in Metal's assigned-range
search. Results are identical, and on this Mac total time falls by about 30%.

## The idea, and what changed

A loop has to jump back, stay put or wrap past cell 15, so only those steps need
checking. `every_lap_has_a_landmark` in `formalisation/Formalisation/TreeSearch.lean`
proves this.

Saving the state only the *first* time each looping instruction runs misses 23.76% of
loops: many programs pass one on the way into a loop, and that exact state never comes
back. So the saved state is replaced after 1, 2, 4, 8, ... of these steps, which sooner
or later saves one inside the loop. The last three saved states are kept.

A match compares memory, both registers and the address, so it is always a real loop.
Only one copy of the program runs.

## Measurements

End to end on Robert's Mac, at 16 random places the server could hand out. All outcome
counts, best scores and winners matched.

| Search | Programs per place | Total time | Range of gains |
|---|---|---|---|
| WebGPU in Chromium | 2^30 | 1.41x faster | 0.97x to 1.52x |
| Metal | 2^28 | 1.49x faster | 1.19x to 1.66x |

One further WebGPU place, `43f04a6c`, was about 10% slower. Easy places can lose a
little; slow ones, which take most of the time, gain most.

## Where it was not adopted

- **Tree search (proposal 052):** it already remembers states. A larger table was only
  1.03x faster in Chromium, for 16 times the table memory.
- **One-at-a-time CPU search:** about 2x faster in the experiment, but volunteer runs no
  longer use that search.
- **Metal's other modes:** not tried.

The experiment is described in
`c-impl/benchmarks/loop-landmarks-hill-climb-2026-12-27.md`.

## Not covered

Only this Mac's GPU was tested. Other makes may gain less, or lose.
