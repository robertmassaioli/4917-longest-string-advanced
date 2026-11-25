import Formalisation.Machine

/-!
# Initial LOADs from zero-padded cells

The initial contents of any cell beyond the program length are zero, but
equality of those first LOAD results is not by itself a whole-program
equivalence: later stores and repeated entries can distinguish the cells.
This module records one exact, narrow equivalent pair and a counterexample to
the tempting unrestricted quotient.
-/

namespace Formalisation

/-- Two concrete length-three programs differ only in the address used by the
first LOAD. Both selected addresses are zero-padded; the next instruction is
HALT. Their first two steps have the same observable behavior. -/
theorem load_from_padding_then_halt_equivalent :
    let left := initialState [9, 3, 0]
    let right := initialState [9, 4, 0]
    (step left).output = (step right).output ∧
    (step left).state.r0 = (step right).state.r0 ∧
    (step left).state.r1 = (step right).state.r1 ∧
    (step left).state.pc = (step right).state.pc ∧
    (step (step left).state).halted = true ∧
    (step (step right).state).halted = true ∧
    (step (step left).state).output = none ∧
    (step (step right).state).output = none ∧
    (step (step left).state).state.r0 = (step (step right).state).state.r0 ∧
    (step (step left).state).state.r1 = (step (step right).state).state.r1 ∧
    (step (step left).state).state.pc = (step (step right).state).state.pc := by
  decide

/-- Re-entering the same LOAD after a store distinguishes two initially
zero-padded target cells. Both programs have length seven; address 8 or 9 is
initially zero in each. The loop increments R0, stores it to cell 8, then
jumps back to the LOAD. On the second LOAD, the left program reads 1 while the
right program still reads 0. -/
theorem repeated_entry_distinguishes_padded_load_targets :
    let left := initialState [9, 8, 3, 11, 8, 13, 0]
    let right := initialState [9, 9, 3, 11, 8, 13, 0]
    (left.memory 8 = 0) ∧ (left.memory 9 = 0) ∧
    (right.memory 8 = 0) ∧ (right.memory 9 = 0) ∧
    let leftAfterFive := (step (step (step (step (step left).state).state).state).state).state
    let rightAfterFive := (step (step (step (step (step right).state).state).state).state).state
    leftAfterFive.r0 = 1 ∧ rightAfterFive.r0 = 0 := by
  decide

end Formalisation
