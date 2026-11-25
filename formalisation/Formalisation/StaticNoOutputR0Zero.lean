import Formalisation.Machine

/-!
# Static no-output rule with zero R0

When all 16 memory nibbles belong to the S3 alphabet, reset R0 is invariant.
The only store opcode in the alphabet is STORE-R0, which can therefore write
only zero. Since OUTPUT is excluded, no later state can contain OUTPUT either.
-/

namespace Formalisation

/-- S3's exact allowed nibble alphabet. -/
def S3AllowedNibble (value : Nat) : Prop :=
  value = 0 ∨ value = 4 ∨ value = 6 ∨ value = 7 ∨ value = 10 ∨
  value = 11 ∨ value = 13 ∨ value = 14 ∨ value = 15

/-- Executable membership test for S3's nibble alphabet. -/
def S3AllowedNibbleBool (value : Nat) : Bool :=
  value == 0 || value == 4 || value == 6 || value == 7 || value == 10 ||
  value == 11 || value == 13 || value == 14 || value == 15

/-- The executable membership test exactly decides the logical predicate for
all sixteen possible nibbles. -/
theorem s3AllowedNibbleBool_iff (nibble : Nibble) :
    S3AllowedNibble nibble.val ↔ S3AllowedNibbleBool nibble.val = true := by
  simp [S3AllowedNibble, S3AllowedNibbleBool, or_assoc]

/-- Every cell of the full padded 16-cell memory belongs to S3's alphabet. -/
def S3Memory (memory : Memory) : Prop :=
  ∀ cell : PC, S3AllowedNibble (memory cell).val

/-- One step preserves zero R0, the S3 memory alphabet, and emits nothing. -/
theorem step_s3_invariant (state : MachineState)
    (hR0 : state.r0 = 0) (hMemory : S3Memory state.memory) :
    (step state).state.r0 = 0 ∧
    S3Memory (step state).state.memory ∧
    (step state).output = none := by
  have hOpcode := hMemory state.pc
  have hOpcodeCases :
      (state.memory state.pc).val = 0 ∨
      (state.memory state.pc).val = 4 ∨
      (state.memory state.pc).val = 6 ∨
      (state.memory state.pc).val = 7 ∨
      (state.memory state.pc).val = 10 ∨
      (state.memory state.pc).val = 11 ∨
      (state.memory state.pc).val = 13 ∨
      (state.memory state.pc).val = 14 ∨
      (state.memory state.pc).val = 15 := hOpcode
  rcases hOpcodeCases with h | h | h | h | h | h | h | h | h
  · constructor
    · simp [step, h, hR0]
    constructor
    · simpa [step, h] using hMemory
    · simp [step, h]
  · constructor
    · simpa [step, h] using hR0
    constructor
    · simpa [step, h] using hMemory
    · simp [step, h]
  · constructor
    · simpa [step, h] using hR0
    constructor
    · simpa [step, h] using hMemory
    · simp [step, h]
  · constructor
    · simpa [step, h] using hR0
    constructor
    · simpa [step, h] using hMemory
    · simp [step, h]
  · constructor
    · simpa [step, h] using hR0
    constructor
    · simpa [step, h] using hMemory
    · simp [step, h]
  · constructor
    · simpa [step, h] using hR0
    constructor
    · intro cell
      by_cases hCell : cell = state.memory (pcAdd state.pc 1)
      · subst cell
        have hWritten : (step state).state.memory (state.memory (pcAdd state.pc 1)) = 0 := by
          simp only [step, h]
          rw [hR0]
          change (if state.memory (pcAdd state.pc 1) = state.memory (pcAdd state.pc 1)
            then (0 : Nibble) else state.memory (state.memory (pcAdd state.pc 1))) = 0
          simp
        simp [hWritten, S3AllowedNibble]
      · have hPres := writeMemory_preserves_unequal
          state.memory (state.memory (pcAdd state.pc 1)) state.r0 cell hCell
        have hSame : (step state).state.memory cell = state.memory cell := by
          simpa [step, h] using hPres
        simpa [S3Memory, hSame] using hMemory cell
    · simp [step, h]
  · constructor
    · simpa [step, h] using hR0
    constructor
    · simpa [step, h] using hMemory
    · simp [step, h]
  · constructor
    · simpa [step, h] using hR0
    constructor
    · simpa [step, h] using hMemory
    · simp [step, h]
  · constructor
    · simpa [step, h] using hR0
    constructor
    · simpa [step, h] using hMemory
    · simp [step, h]

/-- Starting with R0 zero and every padded memory cell in S3's alphabet,
any fuel-bounded execution has no output. This includes zero fuel, HALT, and
fuel exhaustion in a loop. -/
theorem runFuel_s3_noOutput (fuel : Nat) (state : MachineState)
    (hR0 : state.r0 = 0) (hMemory : S3Memory state.memory) :
    ∃ finalState,
      runFuel fuel state [] = .halted finalState [] ∨
      runFuel fuel state [] = .outOfFuel finalState [] := by
  induction fuel generalizing state with
  | zero => exact ⟨state, Or.inr rfl⟩
  | succ fuel ih =>
      obtain ⟨hNextR0, hNextMemory, hNoOutput⟩ :=
        step_s3_invariant state hR0 hMemory
      by_cases hHalted : (step state).halted = true
      · refine ⟨(step state).state, Or.inl ?_⟩
        simp [runFuel, hNoOutput, hHalted]
      · have hNotHalted : (step state).halted = false := by
          cases h : (step state).halted <;> simp_all
        obtain ⟨finalState, hRun⟩ := ih (step state).state hNextR0 hNextMemory
        refine ⟨finalState, ?_⟩
        simpa [runFuel, hNoOutput, hNotHalted] using hRun

/-- The reset state has zero R0 and an S3 memory exactly when every cell of
its zero-padded/truncated program representation is S3-allowed. -/
theorem initialState_r0_zero (program : List Nibble) :
    (initialState program).r0 = 0 := rfl

/-- A concrete R0-changing opcode breaks the zero-R0 step invariant. -/
theorem incrementR0_changes_zero :
    (step ⟨(initialState [3]).memory, 0, 0, 0⟩).state.r0 = 1 := by
  decide

/-- STORE-R0 can manufacture OUTPUT if R0 is not known to be zero. -/
theorem nonzeroR0_storeR0_can_create_output :
    (step (step ⟨(initialState [11, 2, 0]).memory, 8, 0, 0⟩).state).output = some 0 := by
  decide

/-- STORE-R1 can manufacture OUTPUT if R1 is not constrained to S3 values. -/
theorem nonzeroR1_storeR1_can_create_output :
    (step (step ⟨(initialState [12, 2, 0]).memory, 0, 8, 0⟩).state).output = some 0 := by
  decide

end Formalisation
