import Formalisation.Machine
import Formalisation.MonotoneOutput

/-!
# Static absence of output

If the initial memory contains no OUTPUT or STORE opcode, then the program
cannot emit output. STORE is excluded because it is the only instruction
that can mutate memory; with immutable memory, no OUTPUT opcode can become
reachable if none was present initially.

This is only a score bound. It does not classify whether an execution halts
or cycles.
-/

namespace Formalisation

/-- Every cell avoids OUTPUT (8) and both STORE instructions (11 and 12). -/
def NoOutputOrStore (memory : Memory) : Prop :=
  ∀ pc : PC, (memory pc).val ≠ 8 ∧ (memory pc).val ≠ 11 ∧ (memory pc).val ≠ 12

/-- In memory satisfying `NoOutputOrStore`, a step emits nothing and leaves
memory unchanged. -/
theorem step_noOutputOrStore (state : MachineState)
    (hSafe : NoOutputOrStore state.memory) :
    (step state).output = none ∧ (step state).state.memory = state.memory := by
  have hOpcode := hSafe state.pc
  unfold step
  split <;> simp_all

/-- Any fuel-bounded execution from memory with no OUTPUT or STORE opcode
finishes with an empty output trace. `halted` versus `outOfFuel` is left
unclassified. -/
theorem runFuel_noOutputOrStore (fuel : Nat) (state : MachineState)
    (hSafe : NoOutputOrStore state.memory) :
    ∃ finalState,
      runFuel fuel state [] = .halted finalState [] ∨
      runFuel fuel state [] = .outOfFuel finalState [] := by
  induction fuel generalizing state with
  | zero => exact ⟨state, Or.inr rfl⟩
  | succ fuel ih =>
      obtain ⟨hNoOutput, hMemory⟩ := step_noOutputOrStore state hSafe
      by_cases hHalted : (step state).halted = true
      · refine ⟨(step state).state, Or.inl ?_⟩
        simp [runFuel, hNoOutput, hHalted]
      · have hNotHalted : (step state).halted = false := by
          cases h : (step state).halted <;> simp_all
        have hNextSafe : NoOutputOrStore (step state).state.memory := by
          rw [hMemory]
          exact hSafe
        obtain ⟨finalState, hRun⟩ := ih (step state).state hNextSafe
        refine ⟨finalState, ?_⟩
        simpa [runFuel, hNoOutput, hNotHalted] using hRun

/-- The zero-padded one-nibble program `[8]` emits the value zero and then
halts, giving every length's search domain a positive-score witness. -/
theorem positiveScoreWitness :
    ∃ finalState,
      runFuel 2 (initialState [(8 : Nibble)]) [] = .halted finalState [0] ∧
      outputCharacterScore [0] = 1 := by
  refine ⟨{initialState [(8 : Nibble)] with pc := 3}, ?_, rfl⟩
  rfl

end Formalisation
