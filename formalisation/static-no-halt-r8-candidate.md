# R8: exclude HALT and STORE from full memory

## Static predicate and exact scope

At declared length 16, inspect all 16 initial memory cells and accept the
candidate if no cell contains opcode 0, 11, or 12. These are the HALT and the
two STORE opcodes. The theorem `noHaltOrStore_eventuallyRepeats` in
`Formalisation.StaticNoHaltFullMemory` proves both that every state in the
deterministic trajectory is non-halting and that a complete state repeats
within 4096 transitions. The memory is immutable, and there are only
`16 × 16 × 16 = 4096` possible PC/R0/R1 configurations for that fixed memory.
Determinism propagates the repeated pair into a cycle.

This theorem concerns the abstract repeated trajectory `stateAfter`, which
continues taking the deterministic state component even after any hypothetical
halt; the theorem rules that hypothetical out at every step. It does not
make a claim about score beyond the fact that no HALT-terminated execution
exists. It applies to the actual initial memory after zero padding, so all 16
cells must satisfy the predicate.

## Coverage

For length 16, every cell has 13 allowed nibble values, giving exact coverage
`(13/16)^16 = 665416609183179841 / 18446744073709551616`, or approximately
`3.607231%`, before overlap with other predicates.

For any declared length below 16, zero padding puts opcode 0 into memory, so
the full-memory predicate covers zero candidates. If one instead checks only
the declared bytes and forgets padding, the proposed non-halting claim is
false: the length-one program `[1]` has no forbidden opcode among its declared
bytes, but its execution advances to padded cell 1, whose opcode 0 halts.

## Check cost

The direct check scans 16 nibbles and tests each against three forbidden
values. A 16-bit opcode-presence mask can reduce the final test to three bit
checks if opcode frequencies are already maintained during candidate
generation. By itself this predicate does not skip ID-iterator ranges, and
the accepted class is sparse at 3.61%; rescanning every candidate may cost
more than the simulation it avoids. The proof's 4096-state repeat bound is a
static correctness fact, not a recommendation to simulate that many states.
