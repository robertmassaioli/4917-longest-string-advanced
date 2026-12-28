# 055: Search neighbouring programs together on WebGPU

## Open questions

None currently identified. The choices are under "Decisions", with their reasons.

**Status:** Implemented on `hill-climb/20261228-webgpu-neighbour-search`; not yet on `main`.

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
5. Each job returns counts and the best score for each program length. At the end, the
   groups that hold a final best score are searched again by the older shader, which
   lists the winners. If it cannot find one that was counted, the range fails.

## Decisions

- **The older shader stays.** It handles blocks that are not whole, lists winners, and
  takes over if the new search cannot be used.
- **Every run checks the new search first.** The first whole block is searched both
  ways. If the counts or best scores differ, that run uses the older shader throughout.
  This guards against GPUs and drivers nobody here can test.
- **Job size follows the device.** Jobs start at one block, the most the older search
  sends, and grow to 32 blocks while they stay short. A slow job makes the next smaller.
- **Limited memory.** If the full queues cannot be created, small ones for one block at
  a time are tried, then the older search.
- **Very high scores go to the older search.** A waiting program's score is saved in 14
  bits, so from 16,383 characters up the older search finishes the range.
- **A full queue is not an error.** The group is split in half and searched again. One
  block always fits.
- **Saved speed tests are ignored once,** because GPU speeds have changed. The five test
  places stay: they are within 1.2% of the average of 160 random places for WebGPU, one
  WASM worker and eight.
- **Winners are listed once, at the end.** Listing them as soon as a group might hold one
  repeated many early groups for winners that were soon beaten.

## Checks

- WebGPU against the CPU: partial blocks at both ends, a 2^32 boundary, a queue
  overflow, a prefix ending in `0`, ties, and cancelling part-way.
- A complete range with known totals and winner.
- The 64 places the experiment kept for its final test.
- One range through the built service in a browser.

## Measurements

Through the real worker on Robert's Mac (M4 Pro, 20 GPU cores). Totals and winners match
the older search on both ranges that have two times, and at all 64 places below. The
other two ranges were only searched the new way, though their totals add up.

| Test | Older search | Now |
|---|---:|---:|
| Complete range `ac4dfb4` | 220.6 s | 66.4 s (3.3x) |
| Complete range `6daeed6`, a slow place | 777.9 s | 178.5 s (4.4x) |
| Average of 160 random places, 2 seconds each | 230M programs/s | 691M programs/s (3.0x) |
| Complete range `18ae41f`, 268 million ties | not run | 219 s |
| Complete range `d16ff38`, a slow place | not run | 315 s |

- **The 160-place average** leaves out setting up and listing winners. The 230M is from the
  day before.
- **Short searches gain less.** Setting up, starting with small jobs and listing winners
  cost about the same however long the search is. Over the 64 places, 128 blocks (0.2% of
  a range) ran 1.43x faster and 512 blocks 1.92x, and a few were slower than before.
  One of those is in `6daeed6`, which is 4.4x faster as a complete range.
- **Listing winners** took 5% to 9% of three complete ranges whose ties are spread over
  many groups, and almost nothing in `ac4dfb4`.
- **Memory:** queues take 128 MB, or 34 MB if that is refused. The older search's 28 MB
  or so is still needed as well.
- **Job length:** most jobs take under 100 ms. The longest gap between updates was 423 ms.

## Found on the way

In a built service every real run failed at once, on `main` too, since 14 December. Vite
copied the worker without the files it imports. The speed test used another address and
the page tests fake the search, so nothing noticed. Runs now start the right file, and a
page test loads it for real.

A signed-in volunteer then completed range `1111111` on the built service with WebGPU,
and the server accepted it.

## Not covered

- A range whose final ties are spread over nearly every group would be searched almost
  twice, and could be slower than before. None was seen in the ranges tried.

- Metal and the CPU searches do not change.
- Only this Mac's GPU can be tested.
