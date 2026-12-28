# 056: Search neighbouring programs together on Metal

## Open questions

None currently identified. The choices are under "Decisions", with their reasons.

**Status:** Implemented on `hill-climb/20261229-metal-neighbour-search`; not yet on `main`.

**Created:** 2026-12-29

## Summary

The native client's Metal search now uses the idea from proposals 052 and 055: the
beginning that neighbouring programs share runs once. Over 64 fresh random places it is
5.9 times faster than what the client did before, with identical results. The three
complete ranges tried took 40, 93 and 127 seconds on Robert's Mac, each less than WebGPU
needed. Slower ranges exist.

The experiments are in
`c-impl/benchmarks/metal-neighbour-search-hill-climb-2026-12-29.md`.

## How it differs from WebGPU

- **Winners come straight from the search.** Each waiting program remembers its starting
  cells, so a family that halts with a good score is reported as it is found. The CPU
  search's own code then lists its members and counts ties. Nothing is searched twice.
- **Results are exact after every step.** The client saves its progress after each one,
  so winners cannot wait until the end of the range as they do in the browser.
- **Finished threads take new programs.** WebGPU threads wait for the slowest in their
  group. Metal lets a group see how many are still busy, and refill once a quarter are not.

## Decisions

- **Very high scores go to the older search.** A waiting program's score is saved in 19
  bits, so a group with a score of 524,287 or more is searched one program at a time.
- **The older Metal search stays.** It handles partial blocks, checks the first whole
  block, and takes over if the new search is refused, fails or disagrees.
- **The client asks for up to 32 blocks at a time.** It asked for a quarter of one block
  before, which would have kept the new search from ever running. The search itself picks
  jobs that aim to stay under 100 ms, starting from one block.
- **Limited memory.** Queues take 168 MB, or 45 MB if that is refused. The older search's
  25 MB is needed as well.
- **A full queue or winner list is not an error.** The group is split in half and searched
  again. A single block that still does not fit goes to the older search.
- **Saved progress keeps its format,** so a range started before can be finished after.
  The client itself still only resumes work begun by the same build.
- **The `4917-metal-search` command does not change.**

## Checks

`native-metal-range-conformance` compares the new search with the one that runs every
program alone: partial blocks, an ID that crosses 2^32, saving and restoring in the
middle of a block, ties, prefixes ending in zeros, both queue sizes, queues and winner
lists that overflow, and queues that the GPU refuses.

Very high scores were checked separately: with the limit lowered to 63 in a scratch copy,
the older search took over most of the work at eight places and every result matched.
The CPU search is as fast as before its winner code was shared.

GitHub runs this test only if its Mac offers a Metal GPU; otherwise the test skips itself.

## Not covered

- Only this Mac's GPU has been tested.
- The times leave out the client's own work: saving to its database after each step and
  talking to the server. A signed-in client has not been run with this version.
