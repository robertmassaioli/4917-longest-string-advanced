# R3-L5 candidate: quotient LOADs to zero-padded cells

## Finding

The initial value of each cell beyond the program length is zero, so replacing
one LOAD target with another such cell preserves that LOAD's immediate value.
That fact alone does not establish continuation equivalence. A later STORE can
change one of the target cells, and a jump can re-enter the LOAD and expose the
difference. The code locations holding the changed operand can also be
observed as instructions or as operands by other instructions.

`Formalisation/LoadPadding.lean` contains both a narrow positive instance and
a Lean-checked counterexample. `[9,3,0]` and `[9,4,0]` use different initially
zero-padded target cells, then halt immediately. The theorem checks both
steps, their outputs, halt results, and final registers and PC. This concrete
pair is an instance, not a useful general recognizer.

The loop pair
`[9,8,3,11,8,13,0]` and `[9,9,3,11,8,13,0]` starts with cells 8 and 9 equal
to zero in both programs. It loads from the selected cell, increments R0,
stores R0 to cell 8, and jumps back to PC 0. Lean checks that after the fifth
step the left R0 is 1 and the right R0 is 0: repeated entry distinguishes the
targets after the intervening STORE.

## Search decision

No search pruning or quotienting is integrated. A sound general rule would
need to prove that each candidate operand cell is never fetched or otherwise
read in a distinguishable way, and that every potential target cell remains
equivalent across all reachable STOREs and repeated instruction entries.
The present narrow example does not give an ID-family representative scheme or
winner-ID expansion/accounting, so it cannot safely reduce the search space.

## Checks

`zsh -ic 'lake build Formalisation.LoadPadding && lake build Formalisation'`
passes. No C search changes or GPU benchmark were run.
