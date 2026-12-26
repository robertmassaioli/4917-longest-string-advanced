# Length-7 cursor generalisation: first 50 representatives

This worked example follows a cursor-based search that ran every program with
an access trace. That mode was slower than the default and has been removed; see
[proposal 051](../ai-planning/051-condense-search-implementations.md). The
default search, `4917-cpp search --length 7`, uses the same suffix rule, but only
starts tracing after two neighbouring programs behave alike.

An “evaluated” program here is a representative that the cursor actually
simulates. The **generalized program** column shows the fixed prefix followed
by `*` for each untouched cell in the contiguous suffix certified by that
representative's access trace. It is the cursor's suffix pattern, not output
from the older Haskell generalizer. The simulation result is listed separately.

## How the cursor makes its first jump

The first ID is `0x1000000`, which decodes to `[1,0,0,0,0,0,0]` (cell 0 is
the most significant nibble). It halts after 2 steps with 0 output characters.
The trace leaves cells 2–6 untouched, so the cursor's generalized program is
`[1,0,*,*,*,*,*]`. Since the suffix begins at zero, it covers every suffix
from `00000` through `FFFFF`: IDs `0x1000000`–`0x10fffff`, or `16^5 =
1,048,576` programs. It resets the suffix to zero and increments the prefix;
the next representative is `0x1100000`, `[1,1,0,0,0,0,0]`.

Only a contiguous trailing suffix can be skipped. An untouched interior cell
is kept fixed so each aggregate remains a contiguous, non-overlapping numeric
ID interval. When no trailing cell is untouched, the generalized pattern is
the exact program and the cursor advances by one ID.

## First 50 representative simulations

| # | Representative ID | Program | Generalized program | Trailing wildcards | Class size | Simulation result |
|---:|---:|---|---|---:|---:|---|
| 1 | `0x1000000` | `[1,0,0,0,0,0,0]` | `[1,0,*,*,*,*,*]` | 5 | 1,048,576 | halted (2 steps, 0 output chars) |
| 2 | `0x1100000` | `[1,1,0,0,0,0,0]` | `[1,1,0,*,*,*,*]` | 4 | 65,536 | halted (3 steps, 0 output chars) |
| 3 | `0x1110000` | `[1,1,1,0,0,0,0]` | `[1,1,1,0,*,*,*]` | 3 | 4,096 | halted (4 steps, 0 output chars) |
| 4 | `0x1111000` | `[1,1,1,1,0,0,0]` | `[1,1,1,1,0,*,*]` | 2 | 256 | halted (5 steps, 0 output chars) |
| 5 | `0x1111100` | `[1,1,1,1,1,0,0]` | `[1,1,1,1,1,0,*]` | 1 | 16 | halted (6 steps, 0 output chars) |
| 6 | `0x1111110` | `[1,1,1,1,1,1,0]` | `[1,1,1,1,1,1,0]` | 0 | 1 | halted (7 steps, 0 output chars) |
| 7 | `0x1111111` | `[1,1,1,1,1,1,1]` | `[1,1,1,1,1,1,1]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 8 | `0x1111112` | `[1,1,1,1,1,1,2]` | `[1,1,1,1,1,1,2]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 9 | `0x1111113` | `[1,1,1,1,1,1,3]` | `[1,1,1,1,1,1,3]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 10 | `0x1111114` | `[1,1,1,1,1,1,4]` | `[1,1,1,1,1,1,4]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 11 | `0x1111115` | `[1,1,1,1,1,1,5]` | `[1,1,1,1,1,1,5]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 12 | `0x1111116` | `[1,1,1,1,1,1,6]` | `[1,1,1,1,1,1,6]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 13 | `0x1111117` | `[1,1,1,1,1,1,7]` | `[1,1,1,1,1,1,7]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 14 | `0x1111118` | `[1,1,1,1,1,1,8]` | `[1,1,1,1,1,1,8]` | 0 | 1 | halted (8 steps, 1 output chars) |
| 15 | `0x1111119` | `[1,1,1,1,1,1,9]` | `[1,1,1,1,1,1,9]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 16 | `0x111111a` | `[1,1,1,1,1,1,A]` | `[1,1,1,1,1,1,A]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 17 | `0x111111b` | `[1,1,1,1,1,1,B]` | `[1,1,1,1,1,1,B]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 18 | `0x111111c` | `[1,1,1,1,1,1,C]` | `[1,1,1,1,1,1,C]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 19 | `0x111111d` | `[1,1,1,1,1,1,D]` | `[1,1,1,1,1,1,D]` | 0 | 1 | cycled (21 steps, 0 output chars) |
| 20 | `0x111111e` | `[1,1,1,1,1,1,E]` | `[1,1,1,1,1,1,E]` | 0 | 1 | cycled (21 steps, 0 output chars) |
| 21 | `0x111111f` | `[1,1,1,1,1,1,F]` | `[1,1,1,1,1,1,F]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 22 | `0x1111120` | `[1,1,1,1,1,2,0]` | `[1,1,1,1,1,2,0]` | 0 | 1 | halted (7 steps, 0 output chars) |
| 23 | `0x1111121` | `[1,1,1,1,1,2,1]` | `[1,1,1,1,1,2,1]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 24 | `0x1111122` | `[1,1,1,1,1,2,2]` | `[1,1,1,1,1,2,2]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 25 | `0x1111123` | `[1,1,1,1,1,2,3]` | `[1,1,1,1,1,2,3]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 26 | `0x1111124` | `[1,1,1,1,1,2,4]` | `[1,1,1,1,1,2,4]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 27 | `0x1111125` | `[1,1,1,1,1,2,5]` | `[1,1,1,1,1,2,5]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 28 | `0x1111126` | `[1,1,1,1,1,2,6]` | `[1,1,1,1,1,2,6]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 29 | `0x1111127` | `[1,1,1,1,1,2,7]` | `[1,1,1,1,1,2,7]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 30 | `0x1111128` | `[1,1,1,1,1,2,8]` | `[1,1,1,1,1,2,8]` | 0 | 1 | halted (8 steps, 1 output chars) |
| 31 | `0x1111129` | `[1,1,1,1,1,2,9]` | `[1,1,1,1,1,2,9]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 32 | `0x111112a` | `[1,1,1,1,1,2,A]` | `[1,1,1,1,1,2,A]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 33 | `0x111112b` | `[1,1,1,1,1,2,B]` | `[1,1,1,1,1,2,B]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 34 | `0x111112c` | `[1,1,1,1,1,2,C]` | `[1,1,1,1,1,2,C]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 35 | `0x111112d` | `[1,1,1,1,1,2,D]` | `[1,1,1,1,1,2,D]` | 0 | 1 | cycled (21 steps, 0 output chars) |
| 36 | `0x111112e` | `[1,1,1,1,1,2,E]` | `[1,1,1,1,1,2,E]` | 0 | 1 | cycled (21 steps, 0 output chars) |
| 37 | `0x111112f` | `[1,1,1,1,1,2,F]` | `[1,1,1,1,1,2,F]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 38 | `0x1111130` | `[1,1,1,1,1,3,0]` | `[1,1,1,1,1,3,0]` | 0 | 1 | halted (7 steps, 0 output chars) |
| 39 | `0x1111131` | `[1,1,1,1,1,3,1]` | `[1,1,1,1,1,3,1]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 40 | `0x1111132` | `[1,1,1,1,1,3,2]` | `[1,1,1,1,1,3,2]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 41 | `0x1111133` | `[1,1,1,1,1,3,3]` | `[1,1,1,1,1,3,3]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 42 | `0x1111134` | `[1,1,1,1,1,3,4]` | `[1,1,1,1,1,3,4]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 43 | `0x1111135` | `[1,1,1,1,1,3,5]` | `[1,1,1,1,1,3,5]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 44 | `0x1111136` | `[1,1,1,1,1,3,6]` | `[1,1,1,1,1,3,6]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 45 | `0x1111137` | `[1,1,1,1,1,3,7]` | `[1,1,1,1,1,3,7]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 46 | `0x1111138` | `[1,1,1,1,1,3,8]` | `[1,1,1,1,1,3,8]` | 0 | 1 | halted (8 steps, 1 output chars) |
| 47 | `0x1111139` | `[1,1,1,1,1,3,9]` | `[1,1,1,1,1,3,9]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 48 | `0x111113a` | `[1,1,1,1,1,3,A]` | `[1,1,1,1,1,3,A]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 49 | `0x111113b` | `[1,1,1,1,1,3,B]` | `[1,1,1,1,1,3,B]` | 0 | 1 | halted (8 steps, 0 output chars) |
| 50 | `0x111113c` | `[1,1,1,1,1,3,C]` | `[1,1,1,1,1,3,C]` | 0 | 1 | halted (8 steps, 0 output chars) |

The first five representatives certify suffixes of 5, 4, 3, 2, and 1 cells,
covering class sizes `1,048,576`, `65,536`, `4,096`, `256`, and `16`. From row
6 onward there is no untouched trailing cell, so each pattern is exact and each
class contains one program. This is why the IDs then advance by ordinary
hexadecimal counting; for example, rows 19 and 20 are the cycling programs
`[1,1,1,1,1,1,D]` and `[1,1,1,1,1,1,E]`, and each remains its own class.

The output-character count in the final column is the representative's
simulated output. All first 50 representatives produce zero characters except
rows 14, 30, and 46, which produce one. Every listed class has the same
termination behavior as its representative under the cursor's certified
suffix rule.
