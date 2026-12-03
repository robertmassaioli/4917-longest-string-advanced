# Length-7 generalized search: first ten representatives

This follows the experimental generalized path:

    4917-cpp search --length 7 --generalize

Here, “evaluated program” means a representative program that the algorithm
simulates to discover its memory-access trace. It does not enumerate IDs in
ascending order. It keeps a stack of disjoint search regions, simulates one
representative, counts the equivalent class it certifies, then pushes regions
for the parts whose touched cells differ.

## How the first representative is chosen

Each initial region fixes cell 0 to one of 1 through 15 and leaves cells 1–6
free. The program pushes those 15 regions in ascending order onto a LIFO stack,
so the first region popped fixes cell 0 to 15. Its representative sets all
free cells to zero: [15,0,0,0,0,0,0], ID 0xf000000.

The representative executes opcode 15 at cell 0. Since r0 starts at zero, it
does not take the jump; it advances to cell 2, where opcode 0 halts. Its trace
touches cells 0, 1, and 2. Those cells are fixed for this class, while cells
3–6 remain wildcards. This one representative therefore describes 16^4 =
65,536 programs.

The remaining region is split into disjoint children for changes to touched
free cells 1 and 2. Children for cell 1 are pushed first, then children for
cell 2. Because the stack is LIFO, the next representative fixes cell 2 to
15 while cell 1 stays zero: [15,0,15,0,0,0,0]. This pattern repeats as deeper
representatives touch more cells.

## First ten representative simulations

The “class size” column is the number of programs summarized by that
representative. Static-prune counts and termination counts are aggregated over
the class. Cumulative counters are shown after processing each class.

| # | Representative ID | Program cells 0–6 | Execution trace | Class size | Static prunes in class | Termination | Cumulative covered | Cumulative static pruned | Cumulative halted | Cumulative cycled |
|---:|---:|---|---|---:|---:|---|---:|---:|---:|---:|
| 1 | 0xf000000 | [15,0,0,0,0,0,0] | pc 0: opcode 15, r0=0 so fall through; pc 2: opcode 0 halts | 65,536 | 28,561 | halted | 65,536 | 28,561 | 36,975 | 0 |
| 2 | 0xf0f0000 | [15,0,15,0,0,0,0] | pc 0: opcode 15 falls through; pc 2: opcode 15 falls through; pc 4: opcode 0 halts | 256 | 169 | halted | 65,792 | 28,730 | 37,062 | 0 |
| 3 | 0xf0f0f00 | [15,0,15,0,15,0,0] | pc 0, 2, 4: opcode 15 falls through; pc 6: opcode 0 halts | 1 | 1 | halted | 65,793 | 28,731 | 37,062 | 0 |
| 4 | 0xf0f0f0f | [15,0,15,0,15,0,15] | pc 0, 2, 4, 6: opcode 15 falls through; padded cell 8: opcode 0 halts | 1 | 1 | halted | 65,794 | 28,732 | 37,062 | 0 |
| 5 | 0xf0f0f0e | [15,0,15,0,15,0,14] | opcodes 15 at pc 0, 2, 4 fall through; opcode 14 at pc 6 jumps to pc 0; cycle detected | 1 | 1 | cycle | 65,795 | 28,733 | 37,062 | 0 |
| 6 | 0xf0f0f0d | [15,0,15,0,15,0,13] | opcodes 15 at pc 0, 2, 4 fall through; opcode 13 at pc 6 jumps to pc 0; cycle detected | 1 | 1 | cycle | 65,796 | 28,734 | 37,062 | 0 |
| 7 | 0xf0f0f0c | [15,0,15,0,15,0,12] | opcodes 15 at pc 0, 2, 4 fall through; opcode 12 stores r1=0 in cell 0; padded cell 8 halts | 1 | 0 | halted | 65,797 | 28,734 | 37,063 | 0 |
| 8 | 0xf0f0f0b | [15,0,15,0,15,0,11] | opcodes 15 at pc 0, 2, 4 fall through; opcode 11 stores r0=0 in cell 0; padded cell 8 halts | 1 | 0 | halted | 65,798 | 28,734 | 37,064 | 0 |
| 9 | 0xf0f0f0a | [15,0,15,0,15,0,10] | opcodes 15 at pc 0, 2, 4 fall through; opcode 10 loads r1 from cell 0; padded cell 8 halts | 1 | 1 | halted | 65,799 | 28,735 | 37,064 | 0 |
| 10 | 0xf0f0f09 | [15,0,15,0,15,0,9] | opcodes 15 at pc 0, 2, 4 fall through; opcode 9 loads r0 from cell 0; padded cell 8 halts | 1 | 1 | halted | 65,800 | 28,736 | 37,064 | 0 |

“Static prunes in class” counts members with no 8, 11, or 12 anywhere in their
initial program. They are removed from the search result's evaluated
candidate totals even though the representative may still be simulated to
certify the class. That is why representatives 3–6 are simulated even though
their one-member classes are fully statically pruned. Representatives 5 and 6
cycle, but they contribute zero to the cycled counter because their only
members are statically pruned.

For the first class, cells 3–6 are free. There are 13 choices per free cell
that avoid opcodes 8, 11, and 12, so 13^4 = 28,561 members are static prunes.
The remaining 65,536 − 28,561 = 36,975 members contain one of those opcodes
somewhere in cells 3–6, but those cells are never reached. The whole class
halts with zero output, so halted increases by 36,975.

## What gets incremented

After each representative, the generalized search:

1. Increments simulated_representatives by one.
2. Adds the class size to generalized_candidates (the cumulative covered
   column).
3. Adds the class's static subset to statically_pruned.
4. Adds class size minus static prunes to halted, cycled, or errors according
   to the representative's result.
5. Updates best output and tied winners only for non-static halted members.

All ten representatives output zero. The current best starts at 1, so it
stays 1 and winner_count stays 0. No errors occur. After these ten classes,
the counters are 10 simulated representatives, 65,800 generalized
candidates covered, 28,736 statically pruned, 37,064 halted, zero cycled,
best output 1, and zero winners. The reported candidate count is derived from
the non-static termination totals; it is not incremented separately.

This example also shows why the generalized traversal does not look like
incrementing one global program ID: it follows the region stack, and one
representative can account for tens of thousands of programs at once.
