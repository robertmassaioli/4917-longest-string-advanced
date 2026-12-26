# 054: Limit how many tied winners a range lists

## Open questions

None currently identified.

**Status:** Implemented on `claude/faster-cpu-search`; not yet on `main`.

**Created:** 2026-12-27

## Summary

Each result now lists at most 1,000 tied programs per program length, always the lowest
IDs, along with an exact count of every tie. Before this, one range could fill a
computer's memory.

## The problem

A long program is recorded only if it prints more than 15 characters. That limits the
score, not how many programs share it, and every tie was stored.

`18AE41F` followed by two zeros prints 172 characters without reading its last seven
cells, so all 16^7 = 268 million programs that start that way tie. After 72 million of
them the list had passed 1.5 GB, where the test stopped it. The tree search (proposal
052) made this worse, by getting there in 0.3 seconds where the old search took 39.

In a sample of 600 random ranges, searched for half a second each, one passed a million
winners. The next highest had 32,000.

## What changed

- **CPU search:** a family of programs that behave the same is counted with arithmetic,
  and only the IDs that could be listed are written out.
- **WebGPU and Metal:** programs arrive in ID order, so the first 1,000 are kept and the
  rest are counted.
- **Several browser workers:** counts are added, and the lowest 1,000 IDs are kept.
- **Results sent to the server:** `LengthResult` has a new `tied_programs` field, sent
  only when some ties are not listed. The server checks it, and includes it when it
  compares two volunteers' results.
- **Upload size:** a range can list about 87 KB of winners, but the server refused any
  upload over 80 KB, so such a range could never be submitted. Results now have their own
  allowance of 128 KB each.
- **Leaderboard:** unlisted ties are added to the total for their score. It already
  listed only 1,000 programs per score (proposal 046).
- **Saved progress in the native app:** the format is now version 2. Version 1 files
  still load, and are trimmed.

Always keeping the lowest IDs means that every search, and every way of splitting a
range between workers, gives the same list.

## Older clients

A client from before this change lists every tie. The server trims that list to the same
form, so it still matches a newer client's result for the same range. Results that list
every tie keep the same digest as before.

A browser page that was already open before the update won't recognise the trimmed
receipt for a result with more than 1,000 ties, so it will keep retrying that upload.
Reloading the page fixes it. The service isn't live yet, so this isn't handled further.

## What is lost

Programs past the first 1,000 are counted but not named. They can be found again by
searching the range.
