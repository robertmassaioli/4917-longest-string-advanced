import Formalisation.Machine
import Init.Omega

/-!
# Suffix independence for the 4917 machine

This module proves the core simulation rule needed by certified range
pruning: if two reset memories differ only in a set of cells, and every cell
read or written by the reference execution lies outside that set, both runs
produce the same events and stay in lockstep outside the varying cells.

Lean checks these theorems during development/CI. The module defines no
runtime dependency on Lean; the production verifier is a separate concern.
-/

set_option linter.unusedSimpArgs false

namespace Formalisation

/-- Two machine states are related when control/register state agrees and
memory agrees everywhere outside the varying-cell predicate. -/
def SameOutside (varying : PC → Prop) (left right : MachineState) : Prop :=
  left.pc = right.pc ∧
  left.r0 = right.r0 ∧
  left.r1 = right.r1 ∧
  ∀ cell, ¬ varying cell → left.memory cell = right.memory cell

/-- The addresses whose contents an instruction at this state can read or
write. Stores include their destination because changing that cell would
make the post-step memories differ inside the alleged fixed region. -/
def stepTouches (state : MachineState) (cell : PC) : Prop :=
  cell = state.pc ∨
  (8 ≤ (state.memory state.pc).val ∧
    (state.memory state.pc).val ≤ 15 ∧
    cell = pcAdd state.pc 1) ∨
  ((state.memory state.pc).val = 9 ∨
    (state.memory state.pc).val = 10 ∨
    (state.memory state.pc).val = 11 ∨
    (state.memory state.pc).val = 12) ∧
    cell = state.memory (pcAdd state.pc 1)

/-- The current step does not inspect or update any varying cell. -/
def StepOutside (varying : PC → Prop) (state : MachineState) : Prop :=
  ∀ cell, stepTouches state cell → ¬ varying cell

theorem writeMemory_sameOutside (varying : PC → Prop) {memory other : Memory}
    {address : PC} {value : Nibble}
    (hSame : ∀ cell, ¬ varying cell → memory cell = other cell) :
    ∀ cell, ¬ varying cell →
      writeMemory memory address value cell = writeMemory other address value cell := by
  intro cell hCell
  by_cases hEq : cell = address
  · subst cell
    simp [writeMemory]
  · simp [writeMemory, hEq, hSame cell hCell]

theorem sameOutside_read (varying : PC → Prop) {left right : MachineState}
    (hSame : SameOutside varying left right) {cell : PC}
    (hFixed : ¬ varying cell) :
    left.memory cell = right.memory cell := by
  exact hSame.2.2.2 cell hFixed

/-- One-step simulation: a safe step from related memories has the same halt
and output events, and leaves states related outside the suffix. -/
theorem step_sameOutside (varying : PC → Prop) {left right : MachineState}
    (hSame : SameOutside varying left right)
    (hSafe : StepOutside varying left) :
    (step left).halted = (step right).halted ∧
    (step left).output = (step right).output ∧
    SameOutside varying (step left).state (step right).state := by
  rcases hSame with ⟨hPC, hR0, hR1, hMem⟩
  have hFetchFixed : ¬ varying left.pc := by
    apply hSafe left.pc
    exact Or.inl rfl
  have hFetch : left.memory left.pc = right.memory left.pc :=
    hMem left.pc hFetchFixed
  have hOpBound : (left.memory left.pc).val < 16 :=
    Fin.isLt (left.memory left.pc)
  have hOpcodeCases :
      (left.memory left.pc).val = 0 ∨
      (left.memory left.pc).val = 1 ∨
      (left.memory left.pc).val = 2 ∨
      (left.memory left.pc).val = 3 ∨
      (left.memory left.pc).val = 4 ∨
      (left.memory left.pc).val = 5 ∨
      (left.memory left.pc).val = 6 ∨
      (left.memory left.pc).val = 7 ∨
      (left.memory left.pc).val = 8 ∨
      (left.memory left.pc).val = 9 ∨
      (left.memory left.pc).val = 10 ∨
      (left.memory left.pc).val = 11 ∨
      (left.memory left.pc).val = 12 ∨
      (left.memory left.pc).val = 13 ∨
      (left.memory left.pc).val = 14 ∨
      (left.memory left.pc).val = 15 := by omega
  have hOperandFixed (opcode : Nat)
      (hOpcodeValue : (left.memory left.pc).val = opcode)
      (hLong : 8 ≤ opcode ∧ opcode ≤ 15) :
      ¬ varying (pcAdd left.pc 1) := by
    apply hSafe (pcAdd left.pc 1)
    apply Or.inr
    apply Or.inl
    simp [hOpcodeValue, hLong]
  have hIndirectFixed (opcode : Nat)
      (hOpcodeValue : (left.memory left.pc).val = opcode)
      (hIndirect : opcode = 9 ∨ opcode = 10 ∨ opcode = 11 ∨ opcode = 12) :
      ¬ varying (left.memory (pcAdd left.pc 1)) := by
    apply hSafe (left.memory (pcAdd left.pc 1))
    apply Or.inr
    apply Or.inr
    simp [hOpcodeValue, hIndirect]
  have hOperand (opcode : Nat)
      (hOpcodeValue : (left.memory left.pc).val = opcode)
      (hLong : 8 ≤ opcode ∧ opcode ≤ 15) :
      left.memory (pcAdd left.pc 1) = right.memory (pcAdd left.pc 1) := by
    have hFixed := hOperandFixed opcode hOpcodeValue hLong
    exact hMem (pcAdd left.pc 1) hFixed
  have hTarget (opcode : Nat)
      (hOpcodeValue : (left.memory left.pc).val = opcode)
      (hIndirect : opcode = 9 ∨ opcode = 10 ∨ opcode = 11 ∨ opcode = 12) :
      left.memory (left.memory (pcAdd left.pc 1)) =
        right.memory (right.memory (pcAdd left.pc 1)) := by
    have hLong : 8 ≤ opcode ∧ opcode ≤ 15 := by omega
    have hOperands := hOperand opcode hOpcodeValue hLong
    have hTargetFixed := hIndirectFixed opcode hOpcodeValue hIndirect
    calc
      left.memory (left.memory (pcAdd left.pc 1)) =
          right.memory (left.memory (pcAdd left.pc 1)) :=
        hMem (left.memory (pcAdd left.pc 1)) hTargetFixed
      _ = right.memory (right.memory (pcAdd left.pc 1)) := by rw [hOperands]
  rcases hOpcodeCases with hOp | hOps
  · simp [SameOutside, step, hOp, hPC.symm, hR0, hR1, hFetch.symm, hMem, writeMemory] <;> (intro cell hFixed; exact hMem cell hFixed)
  · rcases hOps with hOp | hOps
    · simp [SameOutside, step, hOp, hPC.symm, hR0, hR1, hFetch.symm, hMem, writeMemory] <;> (intro cell hFixed; exact hMem cell hFixed)
    · rcases hOps with hOp | hOps
      · simp [SameOutside, step, hOp, hPC.symm, hR0, hR1, hFetch.symm, hMem, writeMemory] <;> (intro cell hFixed; exact hMem cell hFixed)
      · rcases hOps with hOp | hOps
        · simp [SameOutside, step, hOp, hPC.symm, hR0, hR1, hFetch.symm, hMem, writeMemory] <;> (intro cell hFixed; exact hMem cell hFixed)
        · rcases hOps with hOp | hOps
          · simp [SameOutside, step, hOp, hPC.symm, hR0, hR1, hFetch.symm, hMem, writeMemory] <;> (intro cell hFixed; exact hMem cell hFixed)
          · rcases hOps with hOp | hOps
            · simp [SameOutside, step, hOp, hPC.symm, hR0, hR1, hFetch.symm, hMem, writeMemory] <;> (intro cell hFixed; exact hMem cell hFixed)
            · rcases hOps with hOp | hOps
              · simp [SameOutside, step, hOp, hPC.symm, hR0, hR1, hFetch.symm, hMem, writeMemory] <;> (intro cell hFixed; exact hMem cell hFixed)
              · rcases hOps with hOp | hOps
                · simp [SameOutside, step, hOp, hPC.symm, hR0, hR1, hFetch.symm, hMem, writeMemory] <;> (intro cell hFixed; exact hMem cell hFixed)
                · rcases hOps with hOp | hOps
                  · have hOpMem := hOperand 8 hOp (by omega)
                    simp [SameOutside, step, hOp, hPC.symm, hR0, hR1, hFetch.symm, hMem, writeMemory, hOpMem] <;> (intro cell hFixed; exact hMem cell hFixed)
                  · rcases hOps with hOp | hOps
                    · have hOpMem := hOperand 9 hOp (by omega)
                      have hTargetMem := hTarget 9 hOp (by omega)
                      simp [SameOutside, step, hOp, hPC.symm, hR0, hR1, hFetch.symm, hMem, writeMemory,
                        hOpMem.symm]
                      have hTargetCommon :
                          left.memory (left.memory (pcAdd left.pc 1)) =
                            right.memory (left.memory (pcAdd left.pc 1)) := by
                        calc
                          _ = right.memory (right.memory (pcAdd left.pc 1)) := hTargetMem
                          _ = right.memory (left.memory (pcAdd left.pc 1)) := by rw [← hOpMem]
                      constructor
                      · exact hTargetCommon
                      · exact hMem
                    · rcases hOps with hOp | hOps
                      · have hOpMem := hOperand 10 hOp (by omega)
                        have hTargetMem := hTarget 10 hOp (by omega)
                        simp [SameOutside, step, hOp, hPC.symm, hR0, hR1, hFetch.symm, hMem, writeMemory,
                          hOpMem.symm]
                        have hTargetCommon :
                            left.memory (left.memory (pcAdd left.pc 1)) =
                              right.memory (left.memory (pcAdd left.pc 1)) := by
                          calc
                            _ = right.memory (right.memory (pcAdd left.pc 1)) := hTargetMem
                            _ = right.memory (left.memory (pcAdd left.pc 1)) := by rw [← hOpMem]
                        constructor
                        · exact hTargetCommon
                        · exact hMem
                      · rcases hOps with hOp | hOps
                        · have hOpMem := hOperand 11 hOp (by omega)
                          have hTargetMem := hTarget 11 hOp (by omega)
                          have hWriteFixed :
                              ¬ varying (left.memory (pcAdd left.pc 1)) :=
                            hIndirectFixed 11 hOp (by omega)
                          simp [SameOutside, step, hOp, hPC.symm, hR0, hR1, hFetch.symm, hMem, writeMemory,
                            hOpMem.symm, hTargetMem.symm, writeMemory, hWriteFixed] <;> (intro cell hFixed; exact writeMemory_sameOutside varying hMem cell hFixed)
                        · rcases hOps with hOp | hOps
                          · have hOpMem := hOperand 12 hOp (by omega)
                            have hTargetMem := hTarget 12 hOp (by omega)
                            have hWriteFixed :
                                ¬ varying (left.memory (pcAdd left.pc 1)) :=
                              hIndirectFixed 12 hOp (by omega)
                            simp [SameOutside, step, hOp, hPC.symm, hR0, hR1, hFetch.symm, hMem, writeMemory,
                              hOpMem.symm, hTargetMem.symm, writeMemory, hWriteFixed] <;> (intro cell hFixed; exact writeMemory_sameOutside varying hMem cell hFixed)
                          · rcases hOps with hOp | hOps
                            · have hOpMem := hOperand 13 hOp (by omega)
                              simp [SameOutside, step, hOp, hPC.symm, hR0, hR1,
                                hFetch.symm, hOpMem.symm, hMem, writeMemory] <;> (intro cell hFixed; exact hMem cell hFixed)
                            · rcases hOps with hOp | hOp
                              · have hOpMem := hOperand 14 hOp (by omega)
                                simp [SameOutside, step, hOp, hPC.symm, hR0, hR1,
                                  hFetch.symm, hOpMem.symm, hMem, writeMemory] <;> (intro cell hFixed; exact hMem cell hFixed)
                              · have hOpMem := hOperand 15 hOp (by omega)
                                simp [SameOutside, step, hOp, hPC.symm, hR0, hR1,
                                  hFetch.symm, hOpMem.symm, hMem, writeMemory] <;> (intro cell hFixed; exact hMem cell hFixed)

/-- State reached after exactly `n` instructions, ignoring whether an earlier
instruction halted. This is useful for stating a bounded lockstep invariant. -/
def iterateState : Nat → MachineState → MachineState
  | 0, state => state
  | n + 1, state => (step (iterateState n state)).state

/-- If every step along the left execution is safe, related memories remain
related after every prefix of the execution. -/
theorem iterateState_sameOutside (varying : PC → Prop)
    {left right : MachineState} (hSame : SameOutside varying left right)
    (fuel : Nat)
    (hSafe : ∀ index, index < fuel → StepOutside varying (iterateState index left)) :
    ∀ index, index ≤ fuel →
      SameOutside varying (iterateState index left) (iterateState index right) := by
  induction fuel with
  | zero =>
      intro index hIndex
      have hZero : index = 0 := by omega
      subst index
      exact hSame
  | succ fuel ih =>
      intro index hIndex
      by_cases hZero : index = 0
      · subst index
        exact hSame
      · obtain ⟨prior, rfl⟩ := Nat.exists_eq_succ_of_ne_zero hZero
        have hPrior : prior ≤ fuel := by omega
        have hRelated := ih (fun i hi => hSafe i (by omega)) prior hPrior
        have hStepSafe : StepOutside varying (iterateState prior left) :=
          hSafe prior (by omega)
        have hStepped := step_sameOutside varying hRelated hStepSafe
        simpa [iterateState] using hStepped.2.2

/-- At every step before the bound, the two executions agree on whether they
halt and on the optional output value emitted at that step. -/
theorem iterateState_events_same (varying : PC → Prop)
    {left right : MachineState} (hSame : SameOutside varying left right)
    (fuel : Nat)
    (hSafe : ∀ index, index < fuel → StepOutside varying (iterateState index left)) :
    ∀ index, index < fuel →
      (step (iterateState index left)).halted =
        (step (iterateState index right)).halted ∧
      (step (iterateState index left)).output =
        (step (iterateState index right)).output := by
  intro index hIndex
  have hRelated := iterateState_sameOutside varying hSame fuel hSafe index (by omega)
  have hStep := step_sameOutside varying hRelated (hSafe index hIndex)
  exact ⟨hStep.1, hStep.2.1⟩

end Formalisation
