import Formalisation.Machine

/-!
# Operand of an initially untaken JNZ

Reset R0 is zero, so an opcode 15 at PC 0 falls through to PC 2. Its operand
does not affect that transition. This file proves a deliberately narrow
terminal case and records a counterexample to treating that first transition
as a global operand-erasure rule.
-/

namespace Formalisation

/-- Forget final machine state while retaining the observable execution
classification and output trace. -/
def runObservation : RunResult → Bool × List Nibble
  | .halted _ outputRev => (true, outputRev)
  | .outOfFuel _ outputRev => (false, outputRev)

/-- If PC 0 is JNZ and PC 2 is HALT, changing the operand at PC 1 cannot
change the observable result for any fuel. The operand is ignored on the
initial untaken branch and execution halts at PC 2 before any later fetch. -/
theorem untakenJnz_operand_irrelevant_before_immediate_halt
    (operandA operandB : Nibble) (fuel : Nat) :
    runObservation (runFuel fuel (initialState [15, operandA, 0]) []) =
      runObservation (runFuel fuel (initialState [15, operandB, 0]) []) := by
  cases fuel with
  | zero => rfl
  | succ fuel =>
      cases fuel with
      | zero => rfl
      | succ fuel =>
          simp [runFuel, runObservation, step, initialState, pcAdd,
            Fin.ofNat]

/-- A return to PC 0 after R0 becomes nonzero makes the original JNZ operand
observable. The two programs differ only at cell 1. After the return, the
JNZ in `[15,2,3,13,0]` jumps to PC 2, while the variant with operand 4 jumps
to PC 4. -/
theorem returnedJnz_observes_original_operand :
    (step (step (step (step (initialState [15, 2, 3, 13, 0])).state).state).state).state.pc =
      2 ∧
    (step (step (step (step (initialState [15, 4, 3, 13, 0])).state).state).state).state.pc =
      4 := by
  decide

end Formalisation
