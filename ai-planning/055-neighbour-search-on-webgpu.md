# 055: Search neighbouring programs together on WebGPU

## Open questions

None currently identified. The choices are under "Decisions", with their reasons.

**Status:** Being implemented on `hill-climb/20261228-webgpu-neighbour-search`.

**Created:** 2026-12-28

## Summary

The CPU search (proposal 052) runs the beginning that neighbouring programs share only
once. An experiment showed that the same idea, combined with regrouping long programs,
makes the browser's GPU search about 3.2 times faster with identical results. This
proposal brings it to volunteers' WebGPU runs.

The experiment is described in
`web/browser/benchmarks/webgpu-neighbour-search-hill-climb-2026-12-28.md`.

## How it works

1. A block of 1,048,576 neighbours starts as one program with five undecided cells.
2. Programs run in waves. One that reads an undecided cell waits in a queue, and the
   next wave runs its 16 children.
3. One that runs out of steps waits in a second queue, so long programs are grouped
   with each other instead of holding up short ones.
4. The CPU search's "never halts" proof removes many loops without running them.
5. Each job returns counts and the best score for each program length. Only a group that
   could change the winner list is searched again, by today's shader, to list winners.

## Decisions

- **Today's shader stays.** It handles blocks that are not whole, lists winners, and
  takes over if the new search cannot be used.
- **Every run checks the new search first.** The first whole block is searched both
  ways. If the counts or best scores differ, that run uses today's shader throughout.
  This guards against GPUs and drivers nobody here can test.
- **Job size follows the device.** Jobs start at one block, the most today's search
  sends, and grow to 32 blocks while they stay short. A slow job makes the next smaller.
- **Limited memory.** If the full queues cannot be created, small ones for one block at
  a time are tried, then today's search.
- **A full queue is not an error.** The group is split in half and searched again. One
  block always fits.
- **Saved speed tests are ignored once,** because GPU speeds have changed. The five test
  places are checked against random ones again.

## Checks

- WebGPU against the CPU: partial blocks at both ends, a 2^32 boundary, a queue
  overflow, a prefix ending in `0`, ties, and cancelling part-way.
- A complete range with known totals and winner.
- The 64 places the experiment kept for its final test.
- One range through the built service in a browser.

## Not covered

- Metal and the CPU searches do not change.
- Only this Mac's GPU can be tested.
