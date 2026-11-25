# R7: exclude OUTPUT and STORE opcodes

## Predicate and theorem scope

For an initial 16-cell memory, scan all cells and accept the static rule when
none contains opcode 8, 11, or 12. Opcode 8 is OUTPUT; opcodes 11 and 12 are
the only STORE instructions. The Lean predicate `NoOutputOrStore` and theorem
`runFuel_noOutputOrStore` are in `Formalisation.StaticNoOutput`.

The proof establishes that every fuel-bounded execution has an empty output
trace. A step cannot emit because its opcode is not 8. It cannot change memory
because its opcode is not 11 or 12. The same predicate therefore holds at
every later step. This proves a score bound of zero; it does not classify an
execution as halting or cycling, and it does not distinguish a halt from fuel
exhaustion.

## Coverage

For declared length `N` with zero padding, each of the `N` program positions
must be one of the 13 allowed nibbles, while padding contributes no extra
choice. Under the uniform distribution on declared-length nibble vectors,
coverage is exactly `(13/16)^N`:

| Declared length | Fraction | Coverage |
|---:|---:|---:|
| 7 | 62,748,517 / 268,435,456 | 23.375644% |
| 9 | 10,604,499,373 / 68,719,476,736 | 15.431578% |
| 16 | 665,416,609,183,179,841 / 18,446,744,073,709,551,616 | 3.607231% |

These are candidate counts before overlap with any other pruning predicate.

## Check cost and iterator implications

A direct predicate check reads at most `N` program nibbles, with a small
membership test for each. A 16-bit opcode-presence mask can be computed while
loading or generating a candidate and tested with three bit checks; however,
maintaining that mask across an ID iterator that changes several digits may
require recounting changed values or tracking per-opcode counts. A separate
scan per candidate costs O(N) and does not provide subtree skipping by itself.
Because only about 3.6% of length-16 vectors pass, the savings may not repay
the scan unless opcode presence is already available or the iterator can
skip blocks that contain only excluded-opcode-free candidates.
