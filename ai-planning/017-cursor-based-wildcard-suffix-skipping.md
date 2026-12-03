# Cursor-based skipping for generalized program suffixes

## Status

Implemented experimentally as search --generalize-cursor. The existing
search --generalize region-stack implementation remains available, and the
default search remains the standard sequential baseline.

## Goal

Use the access generalizer to jump over programs whose differences cannot
affect execution, while keeping candidate traversal in ascending numeric ID
order. A program ID is a hexadecimal number: its high nibble is memory cell 0
and its low nibble is the last declared cell. Ordinary increment changes the
last cell first and carries toward cell 0.

The current search --generalize implementation does not use this cursor
strategy. It puts regions on a LIFO stack and explores them depth-first. That
produces correct disjoint coverage, but its representative order can move
away from ascending candidate IDs.

## Cursor algorithm

Start at the first ID with a nonzero cell 0. For each cursor ID:

1. Simulate the program and obtain a conservative access mask from the exact
   machine trace. The mask must cover every instruction fetch, semantically
   used operand, indirect read, write destination, and the complete cycle if
   execution cycles.
2. Starting at the last declared memory cell, walk left while each cell is
   absent from the access mask. This is the contiguous wildcard suffix. Stop
   at the first accessed cell.
3. Hold the fixed prefix through that accessed cell. The suffix cells can vary
   without changing the trace. The current ID may already have nonzero digits
   in the suffix because an earlier cursor step or carry can leave it there.
4. Aggregate the suffix interval from the current suffix value through the
   all-15 suffix value. This is a contiguous, not-yet-visited interval in
   numeric ID order.
5. Advance the cursor to the next prefix value and set the suffix to zero.
   This is equivalent to incrementing the rightmost fixed digit with ordinary
   carry, then clearing every digit to its right. If there is no next prefix,
   the search is complete.

When there is no wildcard suffix, the interval contains only the current ID;
the cursor advances by one. Internal wildcards are not used to enlarge the
interval. They may be exploited by a later representative, but retaining only
the trailing wildcard run keeps every aggregated interval contiguous and
prevents counting the same candidate twice.

### Worked cursor example

For a five-cell program with generalization pattern [1,*,2,*,*], suppose the
cursor is at [1,0,2,0,0]. Cells 3 and 4 form a two-cell wildcard suffix.
The representative certifies all suffix values from 00 through FF for that
fixed prefix, so the cursor next visits [1,0,3,0,0]. The internal wildcard at
cell 1 is not included in this jump. Its variations are handled later as the
cursor reaches them.

If the fixed prefix ends in F, ordinary carry skips that nibble and carries
left through the prefix; all cells to the right are cleared. Wildcard cells
inside the prefix are simply current numeric digits during that carry. This
still resumes at the next not-yet-visited numeric interval.

## Exact result aggregation

Let k be the wildcard suffix length and s the numeric value of the remaining
suffix at the cursor. The interval size is 16^k - s. The representative's
halt, cycle, or error classification applies to every member of that interval
because none of those suffix cells is touched.

Static pruning still excludes programs that contain no output or store
opcode (8, 11, or 12). If the fixed prefix contains one of those opcodes, the
interval has no static members. Otherwise the implementation counts suffix
values greater than or equal to s that contain only the other 13 nibbles.
Those are subtracted from the class's termination and winner totals, matching
baseline accounting.

Winner counts are aggregated over all non-static halted members in the
interval. Since cursor intervals are visited from low to high IDs, the first
ID in an interval is its minimum and the first tied winner remains the
baseline's first winner.

The correctness argument depends on conservative access tracking. If trace
collection cannot be trusted, all locations must be marked accessed and the
cursor must process just the current candidate. Lean proofs may validate the
generalization argument offline; Lean is never run in the search loop.

## CLI

The new cursor implementation is selectable with:

    c-impl/build/make-release/4917-cpp search --length 7 --generalize-cursor --json

The stack-region implementation remains:

    c-impl/build/make-release/4917-cpp search --length 7 --generalize --json

Supplying both flags is rejected. Without either flag, the original
sequential candidate search runs.

## Verification and performance

The release differential test compares baseline, region-stack, and cursor
search result fields at lengths 1 through 4. All fields match for both
generalized modes. A length-7 full search also matched baseline exactly:
candidate count 193,736,532, 172 best output characters, 26 winners, first
winner [1,8,10,14,4,1,15], and identical halt, cycle, error, and static
prune counts.

On an Apple M4 Pro Release build, three serial length-7 runs per mode gave:

| Mode | Run times (seconds) | Median |
| --- | --- | ---: |
| Standard baseline | 4.6408, 4.6101, 4.7568 | 4.6408 |
| Cursor wildcard suffix | 6.9250, 6.9602, 6.9218 | 6.9250 |

The cursor mode took about 49% longer, so this version did not produce a
speedup. It simulated 142,861,785 representatives versus the baseline's
193,736,532 non-statically-pruned candidate executions, about 26% fewer
machine runs. Access tracing and per-representative cursor bookkeeping cost
more than those saved runs. Keep the option experimental and do not replace
the baseline based on these results.

## Recommendation

Retain the cursor implementation as a correctness-checked experiment. Before
promoting it, reduce tracing overhead or reuse generalization information
across adjacent candidates, then repeat the same end-to-end benchmark.
