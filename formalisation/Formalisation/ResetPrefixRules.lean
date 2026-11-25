import Formalisation.MonotoneOutput

/-!
# Exact reset-prefix rules R2–R4

These lemmas describe the execution behavior of the candidate static rules
from `static-analysis-rule-campaign-2026-11-25.md`. States may have arbitrary
memory outside the listed prefix; the reset registers and PC are explicit.
-/

namespace Formalisation.ResetPrefixRules

open Formalisation

private def r2Opcode (opcode : Nat) : Prop :=
  opcode = 8 ∨ opcode = 9 ∨ opcode = 10 ∨ opcode = 11 ∨ opcode = 12 ∨ opcode = 15

/-- R2: every listed two-byte opcode is followed by HALT when cell 2 is zero.
OUTPUT emits exactly the operand; every other listed opcode is silent. -/
theorem r2_second_instruction_halts (s : MachineState)
    (hPC : s.pc = 0)
    (hRegisters : s.r0 = 0 ∧ s.r1 = 0)
    (hOpcode : r2Opcode (s.memory 0).val)
    (hCell2 : s.memory 2 = 0) :
    (step ((step s).state)).halted = true ∧
      (step s).output = (if (s.memory 0).val = 8 then some (s.memory 1) else none) := by
  rcases hOpcode with h8 | h9 | h10 | h11 | h12 | h15
  · simp [step, pcAdd, hPC, h8, hCell2]
  · simp [step, pcAdd, hPC, h9, hCell2]
  · simp [step, pcAdd, hPC, h10, hCell2]
  · have hStoreCell2 : (step s).state.memory 2 = 0 := by
      unfold step
      simp only [hPC, h11, pcAdd]
      change (if (2 : Nibble) = s.memory 1 then s.r0 else s.memory 2) = 0
      by_cases hTarget : (2 : Nibble) = s.memory 1
      · simp [hTarget, hRegisters.1]
      · simpa [hTarget] using hCell2
    simp [step, hPC, h11, pcAdd, hRegisters.1] at hStoreCell2
    constructor
    · simp [step, pcAdd, hPC, h11, hRegisters.1, hStoreCell2]
    · simp [step, pcAdd, hPC, h11]
  · have hStoreCell2 : (step s).state.memory 2 = 0 := by
      unfold step
      simp only [hPC, h12, pcAdd]
      change (if (2 : Nibble) = s.memory 1 then s.r1 else s.memory 2) = 0
      by_cases hTarget : (2 : Nibble) = s.memory 1
      · simp [hTarget, hRegisters.2]
      · simpa [hTarget] using hCell2
    simp [step, hPC, h12, pcAdd, hRegisters.2] at hStoreCell2
    constructor
    · simp [step, pcAdd, hPC, h12, hRegisters.2, hStoreCell2]
    · simp [step, pcAdd, hPC, h12]
  · simp [step, pcAdd, hPC, hRegisters.1, h15, hCell2]

/-- An OUTPUT nibble is at most 15, so its decimal representation has at
most two digits. -/
theorem output_nibble_decimal_width_le_two (value : Nibble) :
    decimalCharacterCount value ≤ 2 :=
  decimalCharacterCount_le_two value

/-- R3: either conditional or unconditional jump with operand cell zero
returns to PC zero, and the complete machine state is a fixed point. -/
theorem r3_fixed_silent_loop (s : MachineState)
    (hPC : s.pc = 0)
    (hRegisters : s.r0 = 0 ∧ s.r1 = 0)
    (hOpcode : (s.memory 0).val = 13 ∨ (s.memory 0).val = 14)
    (hOperand : s.memory 1 = 0) :
    (step s).state = s ∧ (step s).halted = false ∧ (step s).output = none := by
  rcases hOpcode with h13 | h14
  · cases s with
    | mk memory r0 r1 pc => simp_all [step, pcAdd]
  · cases s with
    | mk memory r0 r1 pc => simp_all [step, pcAdd]

/-- Any finite run of the R3 state exhausts fuel without halting, emitting
nothing and leaving the state fixed. This is the finite-run form of the
silent infinite loop. -/
theorem r3_runFuel_never_halts (fuel : Nat) (s : MachineState)
    (hPC : s.pc = 0)
    (hRegisters : s.r0 = 0 ∧ s.r1 = 0)
    (hOpcode : (s.memory 0).val = 13 ∨ (s.memory 0).val = 14)
    (hOperand : s.memory 1 = 0) :
    runFuel fuel s [] = .outOfFuel s [] := by
  induction fuel with
  | zero => rfl
  | succ fuel ih =>
      have hStep := r3_fixed_silent_loop s hPC hRegisters hOpcode hOperand
      simp [runFuel, hStep.1, hStep.2.1, hStep.2.2, ih]

/-- R4: STORE R0/R1 to operand cell 2 writes the reset zero there; the next
instruction halts. This remains true for every initial value in cell 2. -/
theorem r4_store_then_halt (s : MachineState)
    (hPC : s.pc = 0)
    (hRegisters : s.r0 = 0 ∧ s.r1 = 0)
    (hOpcode : (s.memory 0).val = 11 ∨ (s.memory 0).val = 12)
    (hOperand : s.memory 1 = 2) :
    let afterStore := (step s).state
    afterStore.memory 2 = 0 ∧ afterStore.pc = 2 ∧
      (step afterStore).halted = true ∧ (step afterStore).output = none := by
  rcases hOpcode with h11 | h12
  · have hStoreCell2 : (step s).state.memory 2 = 0 := by
      unfold step
      simp only [hPC, h11, pcAdd]
      change (if (2 : Nibble) = s.memory 1 then s.r0 else s.memory 2) = 0
      simp [hOperand, hRegisters.1]
    simp [step, hPC, h11, pcAdd, hRegisters.1] at hStoreCell2
    simp [hOperand] at hStoreCell2
    simp [step, pcAdd, hPC, h11, hOperand, hRegisters.1, hStoreCell2]
  · have hStoreCell2 : (step s).state.memory 2 = 0 := by
      unfold step
      simp only [hPC, h12, pcAdd]
      change (if (2 : Nibble) = s.memory 1 then s.r1 else s.memory 2) = 0
      simp [hOperand, hRegisters.2]
    simp [step, hPC, h12, pcAdd, hRegisters.2] at hStoreCell2
    simp [hOperand] at hStoreCell2
    simp [step, pcAdd, hPC, h12, hOperand, hRegisters.2, hStoreCell2]


end Formalisation.ResetPrefixRules
