import Formalisation.PC

/-!
# The 4917 machine

This module gives a total, executable Lean model of one processor instruction.
It follows the shared processor contract in `spec/processor.md`: memory and
registers are nibbles, addresses wrap modulo 16, operand cells are read from
the pre-step memory, and HALT is reported on the step that executes opcode 0.

Output is represented as an event on a step rather than part of the machine
state. It does not affect future instructions or cycle identity.
-/

namespace Formalisation

abbrev Nibble := Fin 16
abbrev Memory := PC → Nibble

/-- Add an instruction offset to a PC, wrapping in the 16-cell address space. -/
def pcAdd (pc : PC) (offset : Nat) : PC :=
  Fin.ofNat 16 (pc.val + offset)

/-- The complete state that affects future instruction execution. -/
structure MachineState where
  memory : Memory
  r0 : Nibble
  r1 : Nibble
  pc : PC

/-- An instruction's non-state output event, if it emits a value. -/
structure StepResult where
  state : MachineState
  halted : Bool
  output : Option Nibble

private def writeMemory (memory : Memory) (address value : Nibble) : Memory :=
  fun cell => if cell = address then value else memory cell

/-- Writing one memory cell leaves every distinct cell unchanged. -/
theorem writeMemory_preserves_unequal (memory : Memory) (address value cell : Nibble)
    (hCell : cell ≠ address) : writeMemory memory address value cell = memory cell := by
  simp [writeMemory, hCell]

/-- Execute exactly one instruction according to the 4917 processor contract. -/
def step (s : MachineState) : StepResult :=
  let next := pcAdd s.pc 1
  let afterOperand := pcAdd s.pc 2
  let operand := s.memory (pcAdd s.pc 1)
  let target := s.memory operand
  match (s.memory s.pc).val with
  | 0 =>
      ⟨{ s with pc := next }, true, none⟩
  | 1 =>
      ⟨{ s with r0 := Fin.ofNat 16 (s.r0.val + s.r1.val), pc := next }, false, none⟩
  | 2 =>
      ⟨{ s with r0 := Fin.ofNat 16 (s.r0.val + 16 - s.r1.val), pc := next }, false, none⟩
  | 3 =>
      ⟨{ s with r0 := Fin.ofNat 16 (s.r0.val + 1), pc := next }, false, none⟩
  | 4 =>
      ⟨{ s with r1 := Fin.ofNat 16 (s.r1.val + 1), pc := next }, false, none⟩
  | 5 =>
      ⟨{ s with r0 := Fin.ofNat 16 (s.r0.val + 15), pc := next }, false, none⟩
  | 6 =>
      ⟨{ s with r1 := Fin.ofNat 16 (s.r1.val + 15), pc := next }, false, none⟩
  | 7 =>
      ⟨{ s with pc := next }, false, none⟩
  | 8 =>
      ⟨{ s with pc := afterOperand }, false, some operand⟩
  | 9 =>
      ⟨{ s with r0 := target, pc := afterOperand }, false, none⟩
  | 10 =>
      ⟨{ s with r1 := target, pc := afterOperand }, false, none⟩
  | 11 =>
      ⟨{ s with memory := writeMemory s.memory operand s.r0, pc := afterOperand }, false, none⟩
  | 12 =>
      ⟨{ s with memory := writeMemory s.memory operand s.r1, pc := afterOperand }, false, none⟩
  | 13 =>
      ⟨{ s with pc := operand }, false, none⟩
  | 14 =>
      ⟨{ s with pc := if s.r0.val == 0 then operand else afterOperand }, false, none⟩
  | _ =>
      ⟨{ s with pc := if s.r0.val == 0 then afterOperand else operand }, false, none⟩

/-- A list of instruction nibbles, zero-padded and truncated to 16 cells. -/
def initialState (program : List Nibble) : MachineState :=
  { memory := fun cell => program.getD cell.val 0
    r0 := 0
    r1 := 0
    pc := 0 }

/-- The first transition from reset, specialized on the first two program
cells.  Search runners can use this instead of general `step` because reset
fixes both registers and the PC to zero. -/
def initialStep (program : List Nibble) : StepResult :=
  let memory : Memory := fun cell => program.getD cell.val 0
  let operand := program.getD 1 0
  match (program.getD 0 0).val with
  | 0 => ⟨{ memory := memory, r0 := 0, r1 := 0, pc := 1 }, true, none⟩
  | 1 => ⟨{ memory := memory, r0 := 0, r1 := 0, pc := 1 }, false, none⟩
  | 2 => ⟨{ memory := memory, r0 := 0, r1 := 0, pc := 1 }, false, none⟩
  | 3 => ⟨{ memory := memory, r0 := 1, r1 := 0, pc := 1 }, false, none⟩
  | 4 => ⟨{ memory := memory, r0 := 0, r1 := 1, pc := 1 }, false, none⟩
  | 5 => ⟨{ memory := memory, r0 := 15, r1 := 0, pc := 1 }, false, none⟩
  | 6 => ⟨{ memory := memory, r0 := 0, r1 := 15, pc := 1 }, false, none⟩
  | 7 => ⟨{ memory := memory, r0 := 0, r1 := 0, pc := 1 }, false, none⟩
  | 8 => ⟨{ memory := memory, r0 := 0, r1 := 0, pc := 2 }, false, some operand⟩
  | 9 => ⟨{ memory := memory, r0 := memory operand, r1 := 0, pc := 2 }, false, none⟩
  | 10 => ⟨{ memory := memory, r0 := 0, r1 := memory operand, pc := 2 }, false, none⟩
  | 11 => ⟨{ memory := writeMemory memory operand 0, r0 := 0, r1 := 0, pc := 2 }, false, none⟩
  | 12 => ⟨{ memory := writeMemory memory operand 0, r0 := 0, r1 := 0, pc := 2 }, false, none⟩
  | 13 => ⟨{ memory := memory, r0 := 0, r1 := 0, pc := operand }, false, none⟩
  | 14 => ⟨{ memory := memory, r0 := 0, r1 := 0, pc := operand }, false, none⟩
  | _ => ⟨{ memory := memory, r0 := 0, r1 := 0, pc := 2 }, false, none⟩

/-- Every reset-state opcode has the same one-step result in the specialized
transition as in the ordinary machine semantics. -/
theorem initialStep_eq_step (program : List Nibble) :
    initialStep program = step (initialState program) := by
  have hcases :
      (program.getD 0 0).val = 0 ∨ (program.getD 0 0).val = 1 ∨
      (program.getD 0 0).val = 2 ∨ (program.getD 0 0).val = 3 ∨
      (program.getD 0 0).val = 4 ∨ (program.getD 0 0).val = 5 ∨
      (program.getD 0 0).val = 6 ∨ (program.getD 0 0).val = 7 ∨
      (program.getD 0 0).val = 8 ∨ (program.getD 0 0).val = 9 ∨
      (program.getD 0 0).val = 10 ∨ (program.getD 0 0).val = 11 ∨
      (program.getD 0 0).val = 12 ∨ (program.getD 0 0).val = 13 ∨
      (program.getD 0 0).val = 14 ∨ (program.getD 0 0).val = 15 := by
    have hlt := (program.getD 0 0).isLt
    omega
  rcases hcases with h | h | h | h | h | h | h | h | h | h | h | h | h | h | h | h <;>
    simp [initialStep, step, initialState, h, pcAdd, writeMemory]

/-- Result of running for a fixed number of instruction steps. `outputRev`
stores emitted values in reverse order to make each output step inexpensive. -/
inductive RunResult where
  | halted (state : MachineState) (outputRev : List Nibble)
  | outOfFuel (state : MachineState) (outputRev : List Nibble)

/-- Execute at most `fuel` instructions, stopping immediately on HALT. -/
def runFuel : Nat → MachineState → List Nibble → RunResult
  | 0, state, outputRev => .outOfFuel state outputRev
  | fuel + 1, state, outputRev =>
      let result := step state
      let outputRev := match result.output with
        | none => outputRev
        | some value => value :: outputRev
      if result.halted then
        .halted result.state outputRev
      else
        runFuel fuel result.state outputRev


theorem zeroOpcodeHalts (s : MachineState)
    (hOpcode : (s.memory s.pc).val = 0) :
    (step s).halted = true := by
  simp [step, hOpcode]

/-- With at least one unit of fuel, execution at opcode 0 halts immediately
and emits no value. -/
theorem runFuel_zeroOpcode_halts (s : MachineState) (fuel : Nat)
    (hFuel : 0 < fuel)
    (hOpcode : (s.memory s.pc).val = 0) :
    ∃ finalState, runFuel fuel s [] = .halted finalState [] := by
  cases fuel with
  | zero => simp at hFuel
  | succ remaining =>
      simp [runFuel, step, hOpcode]

/-- The operand byte for an instruction at PC 15 is fetched from cell 0. -/
theorem operand_address_wraps_at_pc15 :
    pcAdd (15 : PC) 1 = 0 := by
  decide

/-- A two-byte instruction at PC 15 advances to PC 1 after reading cell 0. -/
theorem after_two_byte_instruction_at_pc15 :
    pcAdd (15 : PC) 2 = 1 := by
  decide

/-- A two-byte instruction at PC 14 reads its operand at 15, then wraps to 0. -/
theorem after_two_byte_instruction_at_pc14 :
    pcAdd (14 : PC) 1 = 15 ∧ pcAdd (14 : PC) 2 = 0 := by
  decide

/-- For OUTPUT at PC 15, the cell-zero operand is emitted and execution
continues at PC 1. -/
theorem output_at_pc15_uses_wrapped_operand (s : MachineState)
    (hPC : s.pc = 15)
    (hOpcode : (s.memory s.pc).val = 8) :
    (step s).output = some (s.memory 0) ∧ (step s).state.pc = 1 := by
  rw [hPC] at hOpcode
  simp [step, hPC, hOpcode]
  rw [operand_address_wraps_at_pc15, after_two_byte_instruction_at_pc15]
  exact ⟨rfl, rfl⟩

end Formalisation
