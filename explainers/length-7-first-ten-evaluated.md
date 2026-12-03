# Length-7 cursor generalisation: first ten representatives

This worked example follows the cursor-based search path:

```sh
4917-cpp search --length 7 --generalize-cursor
```

Here, “evaluated” means a representative program that is actually simulated.
The cursor starts at the first nonzero length-7 ID and moves upward. After
simulating a representative, it can skip a contiguous suffix of memory cells
that the execution trace did not access. The skipped IDs form one contiguous,
disjoint numeric interval. This is different from `--generalize`, which uses
the earlier region-stack traversal.

## How the cursor makes its first jump

The first ID is `0x1000000`, which decodes to cells
`[1,0,0,0,0,0,0]`. Cell 0 is the most significant nibble; the rightmost cell
increments first during ordinary numeric counting.

The representative halts after 2 steps with output 0. Its access trace does
not touch cells 2–6, so those five trailing cells are wildcarded. With the
fixed prefix `[1,0]`, the cursor covers every suffix from `00000` through
`fffff`: the inclusive ID interval `0x1000000`–`0x10fffff`, or
`16^5 = 1,048,576` programs. It then resets that suffix to zero and increments
the prefix, so the next representative is `0x1100000`, or
`[1,1,0,0,0,0,0]`.

Only the contiguous trailing wildcard suffix is skipped. Even if the trace
leaves an interior cell untouched, the cursor does not jump over it, because
doing so would make the aggregated IDs noncontiguous or overlap another
cursor interval.

## First ten representative simulations

“Suffix” is the number of trailing in-length cells omitted by the trace.
“Class” is the number of IDs covered by that representative. Static-prune
counts and termination counts are aggregated over the whole class. Cumulative
totals are shown after each class is processed.

| # | Representative ID | Program cells 0–6 | Simulation result | Suffix | Class size | Static prunes | Halted contribution | Cumulative covered | Cumulative static | Cumulative halted |
|---:|---:|---|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | `0x1000000` | `[1,0,0,0,0,0,0]` | halted, 2 steps, output 0 | 5 | 1,048,576 | 371,293 | 677,283 | 1,048,576 | 371,293 | 677,283 |
| 2 | `0x1100000` | `[1,1,0,0,0,0,0]` | halted, 3 steps, output 0 | 4 | 65,536 | 28,561 | 36,975 | 1,114,112 | 399,854 | 714,258 |
| 3 | `0x1110000` | `[1,1,1,0,0,0,0]` | halted, 4 steps, output 0 | 3 | 4,096 | 2,197 | 1,899 | 1,118,208 | 402,051 | 716,157 |
| 4 | `0x1111000` | `[1,1,1,1,0,0,0]` | halted, 5 steps, output 0 | 2 | 256 | 169 | 87 | 1,118,464 | 402,220 | 716,244 |
| 5 | `0x1111100` | `[1,1,1,1,1,0,0]` | halted, 6 steps, output 0 | 1 | 16 | 13 | 3 | 1,118,480 | 402,233 | 716,247 |
| 6 | `0x1111110` | `[1,1,1,1,1,1,0]` | halted, 7 steps, output 0 | 0 | 1 | 1 | 0 | 1,118,481 | 402,234 | 716,247 |
| 7 | `0x1111111` | `[1,1,1,1,1,1,1]` | halted, 8 steps, output 0 | 0 | 1 | 1 | 0 | 1,118,482 | 402,235 | 716,247 |
| 8 | `0x1111112` | `[1,1,1,1,1,1,2]` | halted, 8 steps, output 0 | 0 | 1 | 1 | 0 | 1,118,483 | 402,236 | 716,247 |
| 9 | `0x1111113` | `[1,1,1,1,1,1,3]` | halted, 8 steps, output 0 | 0 | 1 | 1 | 0 | 1,118,484 | 402,237 | 716,247 |
| 10 | `0x1111114` | `[1,1,1,1,1,1,4]` | halted, 8 steps, output 0 | 0 | 1 | 1 | 0 | 1,118,485 | 402,238 | 716,247 |

For rows 1–5, the representative's touched cells leave the shown suffix
untouched, so the cursor jumps to the next fixed prefix. For rows 6–10, there
is no untouched trailing cell, so each class contains one ID and the cursor
advances by one as an ordinary hexadecimal counter would.

The static rule excludes programs that contain none of opcodes 8, 11, or 12.
In the first class, the five free cells each have 13 values that avoid those
opcodes, giving `13^5 = 371,293` static prunes. The other
`1,048,576 - 371,293 = 677,283` members contain a relevant opcode somewhere
in the suffix; because the trace certifies that suffix cannot affect this
execution, those members also halt with output 0. The same calculation applies
to the shorter suffixes in rows 2–5. Each singleton in rows 6–10 is statically
pruned, so it adds no halted candidate.

## What changes in the counters

Each representative increments the simulated-representative count by one.
Its full class size is added to generalized candidates covered; its static
subset is added to statically pruned; and the non-static remainder is
classified according to the representative's termination result. Here every
representative halts with output 0, but only non-static members contribute to
the halted count.

After these ten simulations, the counters are 10 representatives,
1,118,485 IDs covered, 402,238 statically pruned, 716,247 halted, and zero
cycled or errored. All outputs are zero. Since the initial best output is 1,
the best remains 1 and there are no winners.
