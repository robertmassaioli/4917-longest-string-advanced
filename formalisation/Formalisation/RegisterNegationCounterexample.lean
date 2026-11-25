import Formalisation.Machine

/-!
# Register-negation symmetry: a role-sensitive boundary

This file records a concrete failure of applying an opcode-renaming map to
every program nibble. A byte can be both an instruction and an OUTPUT
literal. Such cells must remain unchanged by a register symmetry, so a
quotient implementation needs a role analysis that rejects this overlap.
-/

namespace Formalisation.RegisterNegationCounterexample

/-- Negating R0 maps INC R0 (3) to DEC R0 (5), while other bytes remain as-is.
This is deliberately the naive whole-vector transformation. -/
def negateR0Byte (byte : Nibble) : Nibble :=
  if byte.val = 3 then 5 else if byte.val = 5 then 3 else byte

def negateR0Program (program : List Nibble) : List Nibble :=
  program.map negateR0Byte

def output (result : RunResult) : List Nibble :=
  match result with
  | .halted _ outputRev => outputRev.reverse
  | .outOfFuel _ outputRev => outputRev.reverse

def source : List Nibble := [3, 8, 3, 0]

theorem naive_negation_changes_output_literal :
    output (runFuel 3 (initialState source) []) ≠
      output (runFuel 3 (initialState (negateR0Program source)) []) := by
  decide

theorem original_output_is_three :
    output (runFuel 3 (initialState source) []) = [3] := by
  decide

theorem transformed_output_is_five :
    output (runFuel 3 (initialState (negateR0Program source)) []) = [5] := by
  decide

end Formalisation.RegisterNegationCounterexample
