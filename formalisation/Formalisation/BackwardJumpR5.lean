import Formalisation.ZeroOpcodePruning
import Init.Omega

/-!
# A narrow static backward-jump loop certificate

This R5 instance restricts the traversed forward prefix to opcodes 1–7.
Consequently every cell before the first opcode 13 is an instruction
boundary, every transition in the interval is silent and one byte wide, and
the interval cannot be modified. A backward target therefore closes a
deterministic silent loop.
-/

namespace Formalisation.BackwardJumpR5

/-- Static R5 certificate for a reset program: cells before `p` are
one-byte register instructions, cell `p` is an unconditional jump, and its
operand is an earlier address. `p ≤ 14` ensures the operand fetch does not
wrap. -/
def MatchesR5 (program : List Nibble) (p : Nat) : Prop :=
  0 < p ∧ p ≤ 14 ∧
  (∀ address, address < p →
    1 ≤ (program.getD address 0).val ∧ (program.getD address 0).val ≤ 7) ∧
  (program.getD p 0).val = 13 ∧
  (program.getD (p + 1) 0).val < p

/-- The reset prefix through the jump instruction remains closed under the
actual machine step, with memory fixed and no halt/output. -/
private def InLoopRegion (program : List Nibble) (jump : Nat)
    (state : MachineState) : Prop :=
  state.memory = (initialState program).memory ∧
  state.pc.val ≤ jump

private theorem registerStepFacts (state : MachineState)
    (hOpcode : 1 ≤ (state.memory state.pc).val ∧
      (state.memory state.pc).val ≤ 7) :
    (step state).halted = false ∧ (step state).output = none ∧
      (step state).state.memory = state.memory ∧
      (step state).state.pc = pcAdd state.pc 1 := by
  have hCases : (state.memory state.pc).val = 1 ∨
      (state.memory state.pc).val = 2 ∨ (state.memory state.pc).val = 3 ∨
      (state.memory state.pc).val = 4 ∨ (state.memory state.pc).val = 5 ∨
      (state.memory state.pc).val = 6 ∨ (state.memory state.pc).val = 7 := by
    omega
  rcases hCases with h | h | h | h | h | h | h <;>
    simp [step, h]

private theorem pcAdd_one_val_of_lt (pc : PC) (h : pc.val < 15) :
    (pcAdd pc 1).val = pc.val + 1 := by
  simp [pcAdd]
  omega

/-- One transition from any state in the certified interval is silent,
nonhalting, and remains in the interval with unchanged memory. -/
private theorem step_preserves_loopRegion
    (program : List Nibble) (target jump : Nat)
    (hBounds : target < jump ∧ jump ≤ 14)
    (hPrefix : ∀ address, address < jump →
      1 ≤ (program.getD address 0).val ∧ (program.getD address 0).val ≤ 7)
    (hJump : (program.getD jump 0).val = 13)
    (hOperand : (program.getD (jump + 1) 0).val = target)
    (state : MachineState) (hRegion : InLoopRegion program jump state) :
    (step state).halted = false ∧ (step state).output = none ∧
      InLoopRegion program jump (step state).state := by
  rcases hRegion with ⟨hMemory, hUpper⟩
  have hPClt16 : state.pc.val < 16 := state.pc.isLt
  by_cases hAtJump : state.pc.val = jump
  · have hOpcode : (state.memory state.pc).val = 13 := by
      have hJumpMod : jump % 16 = jump := Nat.mod_eq_of_lt (by omega)
      have hpc : state.pc = Fin.ofNat 16 jump := by
        apply Fin.ext
        simpa [Fin.ofNat, hJumpMod] using hAtJump
      rw [hMemory, hpc]
      simpa [initialState, hJumpMod] using hJump
    have hJumpMod : jump % 16 = jump := Nat.mod_eq_of_lt (by omega)
    have hNextMod : (jump + 1) % 16 = jump + 1 := Nat.mod_eq_of_lt (by omega)
    have hTargetMod : target % 16 = target := Nat.mod_eq_of_lt (by omega)
    have hpc : state.pc = Fin.ofNat 16 jump := by
      apply Fin.ext
      simpa [Fin.ofNat, hJumpMod] using hAtJump
    have hTarget : state.memory (pcAdd state.pc 1) = Fin.ofNat 16 target := by
      rw [hMemory, hpc]
      have hAddr : pcAdd (Fin.ofNat 16 jump) 1 = Fin.ofNat 16 (jump + 1) := by
        apply Fin.ext
        simp [pcAdd, Fin.ofNat, hJumpMod, hNextMod]
      rw [hAddr]
      apply Fin.ext
      simpa [initialState, Fin.ofNat, hTargetMod, hNextMod] using hOperand
    have hPC : (step state).state.pc = Fin.ofNat 16 target := by
      simp [step, hOpcode, hTarget]
    refine ⟨?_, ?_, ?_⟩
    · simp [step, hOpcode]
    · simp [step, hOpcode]
    · refine ⟨?_, ?_⟩
      · simpa [InLoopRegion, step, hOpcode] using hMemory
      · have hTargetLt16 : target < 16 := by omega
        simpa [hPC, Fin.ofNat, Nat.mod_eq_of_lt hTargetLt16] using Nat.le_of_lt hBounds.1
  · have hPCbefore : state.pc.val < jump := by omega
    have hOpcode : 1 ≤ (state.memory state.pc).val ∧
        (state.memory state.pc).val ≤ 7 := by
      rw [hMemory]
      simpa [initialState] using hPrefix state.pc.val hPCbefore
    rcases registerStepFacts state hOpcode with
      ⟨hNotHalted, hNoOutput, hNextMemory, hNextPC⟩
    have hNextVal : (step state).state.pc.val = state.pc.val + 1 := by
      rw [hNextPC]
      exact pcAdd_one_val_of_lt state.pc (by omega)
    refine ⟨hNotHalted, hNoOutput, ?_⟩
    refine ⟨?_, ?_⟩
    · simpa [InLoopRegion] using hNextMemory.trans hMemory
    · omega

/-- From reset, the program enters a silent loop and never executes HALT.
The theorem gives every bounded run's out-of-fuel state, rather than merely
claiming that no finite simulation happened to observe HALT. -/
theorem matchesR5_neverHalts (program : List Nibble) (p : Nat)
    (hMatch : MatchesR5 program p) (fuel : Nat) :
    ∃ state, runFuel fuel (initialState program) [] = .outOfFuel state [] := by
  rcases hMatch with ⟨hPos, hJumpBound, hPrefix, hOpcode, hOperand⟩
  let target := program.getD (p + 1) 0 |>.val
  have hTarget : target < p := hOperand
  have hStart : InLoopRegion program p (initialState program) := by
    exact ⟨rfl, by simp [initialState]⟩
  have hStepInvariant : ∀ state, InLoopRegion program p state →
      (step state).halted = false ∧ (step state).output = none ∧
        InLoopRegion program p (step state).state := by
    intro state hState
    exact step_preserves_loopRegion program target p ⟨hTarget, hJumpBound⟩
      hPrefix hOpcode rfl state hState
  have hRun : ∀ fuel state, InLoopRegion program p state →
      ∃ finalState, runFuel fuel state [] = .outOfFuel finalState [] := by
    intro remaining
    induction remaining with
    | zero => intro state _; exact ⟨state, rfl⟩
    | succ remaining ih =>
        intro state hRegion
        rcases hStepInvariant state hRegion with ⟨hNotHalted, hNoOutput, hNext⟩
        obtain ⟨finalState, hTail⟩ := ih (step state).state hNext
        refine ⟨finalState, ?_⟩
        simpa [runFuel, hNotHalted, hNoOutput] using hTail
  exact hRun fuel (initialState program) hStart

end Formalisation.BackwardJumpR5
