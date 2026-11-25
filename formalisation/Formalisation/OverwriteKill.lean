import Formalisation.Machine

/-!
# A proved initial-cell overwrite rule

This is a deliberately narrow instance of "overwritten before read".  The
first instruction is `STORE R0` at PC 0, its operand fixes a destination `c`,
and `c` is neither the opcode nor operand cell.  Programs may differ at `c`
only.  Executing that first instruction writes the common initial R0 value to
`c`, making the complete machine states equal before any subsequent fetch.
Consequently all later instruction fetches, operands, branches, and indirect
LOAD reads are covered by ordinary state equality.
-/

namespace Formalisation

/-- Two memories agree everywhere except possibly at the killed cell. -/
def agreeExcept (left right : Memory) (cell : PC) : Prop :=
  ∀ address, address ≠ cell → left address = right address

/-- A `STORE R0` at PC 0 with destination `cell` converges two memories that
differ only in the initial value at `cell`, provided the opcode and operand
cells are distinct from the destination. -/
theorem storeR0_overwrites_initial_cell
    (left right : MachineState) (cell : PC)
    (hPcLeft : left.pc = 0) (hPcRight : right.pc = 0)
    (hR0 : left.r0 = right.r0) (hR1 : left.r1 = right.r1)
    (hAgree : agreeExcept left.memory right.memory cell)
    (hOpcodeRight : (right.memory 0).val = 11)
    (hOperand : left.memory 1 = cell)
    (hNotOpcode : cell ≠ 0) (hNotOperand : cell ≠ 1) :
    step left = step right := by
  have hAtZero : left.memory 0 = right.memory 0 :=
    hAgree 0 (Ne.symm hNotOpcode)
  have hOperandRight : right.memory 1 = cell :=
    (hAgree 1 (Ne.symm hNotOperand)).symm.trans hOperand
  have hWrittenMemory :
      writeMemory left.memory cell right.r0 = writeMemory right.memory cell right.r0 := by
    funext address
    exact writeMemory_cell_eq_of_agree left.memory right.memory cell
      right.r0 right.r0 address hAgree rfl
  simp [step, pcAdd, hPcLeft, hPcRight, hOpcodeRight,
    hOperand, hOperandRight, hR0, hR1, hAtZero, hWrittenMemory]

/-- Exact fixed-fuel observable equivalence follows because the first step
erases the only initial memory difference. This includes arbitrary later
self-modifying code and indirect loads. -/
theorem runFuel_storeR0_overwrite_equiv
    (left right : MachineState) (cell : PC) (fuel : Nat)
    (hPcLeft : left.pc = 0) (hPcRight : right.pc = 0)
    (hR0 : left.r0 = right.r0) (hR1 : left.r1 = right.r1)
    (hAgree : agreeExcept left.memory right.memory cell)
    (hOpcodeRight : (right.memory 0).val = 11)
    (hOperand : left.memory 1 = cell)
    (hNotOpcode : cell ≠ 0) (hNotOperand : cell ≠ 1) :
    0 < fuel → runFuel fuel left [] = runFuel fuel right [] := by
  intro hFuel
  cases fuel with
  | zero => omega
  | succ fuel =>
      have hStep := storeR0_overwrites_initial_cell left right cell
        hPcLeft hPcRight hR0 hR1 hAgree hOpcodeRight
        hOperand hNotOpcode hNotOperand
      simp only [runFuel, hStep]

end Formalisation
