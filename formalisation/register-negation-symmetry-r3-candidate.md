# R3 candidate: register-negation symmetry

## Result

No search-space quotient was implemented. This candidate establishes a Lean
checked counterexample to the naive transformation that renames every program
nibble as though it were an opcode. The proposed quotient therefore remains
open pending a role-sensitive classifier, a whole-run equivalence theorem for
that classifier, and integration with exact candidate accounting.

The concrete program `[3, 8, 3, 0]` increments R0, outputs the literal in cell
2, and halts. Under R0 negation, `INC R0` (3) maps to `DEC R0` (5), but the
same numeric byte in the OUTPUT operand position must remain the literal 3.
Blindly mapping all bytes produces `[5, 8, 5, 0]`, which outputs 5. The checked
theorems `original_output_is_three`, `transformed_output_is_five`, and
`naive_negation_changes_output_literal` are in
`Formalisation.RegisterNegationCounterexample`.

## Requirements for a future safe class

A usable classifier must identify executable opcode positions separately from
literal/control-data positions. It must reject any program where changing a
byte as an opcode would change an OUTPUT literal or a jump target. It must also
reject position collisions where a byte is both a transformable opcode and a
protected operand. LOAD/STORE must be excluded so memory and code remain
immutable. The ADD/SUB rewrite (1↔2 when exactly one register is negated) and
INC/DEC rewrites (3↔5 for R0, 4↔6 for R1) must be accompanied by a Lean checked
step simulation that preserves PC, memory, halt status, and output at each
step, while mapping register values through nibble negation.

For exact search integration, each orbit representative would need to carry
its stabilizer/orbit size and expand all original candidate IDs when counting
best winners and selecting the first winner. The total, searched, skipped,
halted, cycled, error, statically pruned, and winner counts must continue to
account for the original ID space exactly. None of that accounting or class
classification has been implemented here, so this result must not be used to
skip candidates.

## Verification

`lake build` succeeds, and `lake env lean
Formalisation/RegisterNegationCounterexample.lean` checks the individual
counterexample module. No GPU benchmark or search integration was run.
