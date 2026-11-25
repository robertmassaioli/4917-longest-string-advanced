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

The implementation uses a broadword bit-plane check over the packed 64-bit
candidate, so it tests all sixteen nibbles with a fixed sequence of bitwise
operations. The CPU search and Metal kernel classify this rule before invoking
the simulator. Candidate IDs still pass through the outer iterator; the next
optimization would be to generate only the complement class or skip whole
prefix subtrees.

The search starts with the known lower bound 1. Lean theorem
`positiveScoreWitness` proves that `[8]`, using zero padding, emits one
character and halts. Thus a program proved to have score zero cannot tie the
search winner.

## Measured implementation

The same rule was added to the C++ CPU search and Metal kernel. Both retain the
baseline winner results and classify statically-pruned candidates separately.

| Search | Baseline median | Filtered median | Time improvement | Simulations avoided |
|---|---:|---:|---:|---:|
| CPU length 7 | 5.340056 s | 3.959181 s | 25.86% | 57,921,708 of 251,658,240 (23.02%) |
| Metal length 9 | 72.135533 s | 59.178539 s | 17.96% | 9,788,768,652 of 64,424,509,440 (15.19%) |

The CPU retained score 172, 26 tied winners, and first winner
`[1,8,10,14,4,1,15]`. Metal retained score 678 and the unique winner
`[8,8,13,1,14,5,2,6,15]`; the provisional JSONL contained 311 records.
`ctest --test-dir build/make-release --output-on-failure` passed all six C++
tests, including the Metal differential test, and both the module and full Lake
builds passed. The static class materially improved both measured backends,
though it does not yet skip the candidate IDs themselves.
