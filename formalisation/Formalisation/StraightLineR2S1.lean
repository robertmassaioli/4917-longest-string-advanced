import Formalisation.PreRunChecksC
import Formalisation.Counterexamples

/-!
# Round 2 S1: certified straight-line score bound

The decoder's control-flow hypothesis is the existing `NoStorageOrLoopProgram`:
every instruction boundary reachable by the linear decoder has opcode 0–10.
Two-byte instructions (8–10) consume their operand cell regardless of the
operand's value. `initialState` supplies zero padding, so a final two-byte
instruction may read a padded operand and then reach a padded HALT.

The executable certificate below checks the stronger, finite obligation used
to turn that decoded path into an output-character budget. `allowed` is the
decoder's reachable boundary set (including padded HALT cells); the checker
quantifies over every PC and register pair at each admitted boundary. It
checks memory preservation, successor closure, and the per-edge budget.
The certificate can therefore be evaluated before running the candidate.
-/

namespace Formalisation.StraightLineR2S1

open Formalisation.PreRunChecksB
open Formalisation.PreRunChecksC

/-- The remaining character budget at PC `pc` for a declared length `n`.
It is twice the ceiling of half the remaining declared cells, and zero in
zero-padded memory. -/
def remainingBudget (n : Nat) (pc : PC) : Nat :=
  if pc.val < n then 2 * ((n - pc.val + 1) / 2) else 0

/-- Executable S1 certificate: decode the reachable boundaries into `allowed`
and ask the generic finite checker to verify the S1 budget. -/
def checkStraightLineBudget (program : List Nibble) (allowed : PC → Bool) : Bool :=
  verifyStaticPCBudget program allowed (remainingBudget program.length)

/-- A successful S1 certificate bounds the concrete finite-run score by
`2 * ceil(N/2)`. The theorem is conditional on the separately checked decoder
set containing entry and on the certificate accepting. -/
theorem checked_score_bound (program : List Nibble) (allowed : PC → Bool)
    (_hLength : program.length ≤ 14)
    (hEntry : allowed 0 = true)
    (hCheck : checkStraightLineBudget program allowed = true)
    {states score}
    (run : FiniteRun (initialState program) states score) :
    score ≤ 2 * ((program.length + 1) / 2) := by
  have h := verified_budget_bounds_run program allowed
    (remainingBudget program.length) hCheck hEntry run
  by_cases hZero : program.length = 0
  · simp [remainingBudget, hZero] at h ⊢
    exact h
  · have hPositive : 0 < program.length := Nat.pos_of_ne_zero hZero
    simpa [remainingBudget, hPositive] using h

/-- The independent decoder safety predicate implies eventual HALT for every
declared program length at most 14. It rejects only *executed* STORE/jump
opcodes; operands skipped by 8–10 remain unrestricted. -/
theorem decoded_program_halts (program : List Nibble)
    (hLength : program.length ≤ 14)
    (hSafe : NoStorageOrLoopProgram program) :
    EventuallyHalts (initialState program) :=
  shortProgram_eventuallyHalts program hLength hSafe

/-- The same decoded-safe hypothesis bounds every finite run by the
whole-machine monotone score ceiling. This reuses the existing
`shortLinear_static_score_bound` certificate. -/
theorem decoded_safe_score_bound_30 (program : List Nibble)
    (hLength : program.length ≤ 14)
    (hSafe : NoStorageOrLoopProgram program)
    {states score}
    (run : FiniteRun (initialState program) states score) :
    score ≤ 30 :=
  shortLinear_static_score_bound program hLength hSafe run

/-- Combined S1 claim: every decoded-safe program halts, and if its finite
execution has an accepted output-budget certificate, its score is bounded by
the declared-length ceiling. -/
theorem checked_program_halts_and_score_bound (program : List Nibble)
    (allowed : PC → Bool)
    (hLength : program.length ≤ 14)
    (hSafe : NoStorageOrLoopProgram program)
    (hEntry : allowed 0 = true)
    (hCheck : checkStraightLineBudget program allowed = true)
    {states score}
    (run : FiniteRun (initialState program) states score) :
    EventuallyHalts (initialState program) ∧
      score ≤ 2 * ((program.length + 1) / 2) := by
  exact ⟨decoded_program_halts program hLength hSafe,
    checked_score_bound program allowed hLength hEntry hCheck run⟩

/-- For lengths 7, 9, and 16, the closed-form ceiling budgets are 8, 10,
and 16 characters. Length 16 is arithmetic only: S1's no-wrap theorem does
not extend to it. -/
theorem advertised_budgets :
    2 * ((7 + 1) / 2) = 8 ∧
    2 * ((9 + 1) / 2) = 10 ∧
    2 * ((16 + 1) / 2) = 16 := by omega

/-- Executed unconditional jump can invalidate termination: opcode 13 at PC 0
jumps to itself. -/
theorem jump_extension_counterexample :
    let s := initialState [13, 0]
    (step s).halted = false ∧ (step s).state.pc = 0 := by
  decide

/-- Executed STORE invalidates the immutable-memory argument: this program
loads 8 into R1, stores it over cell 4, then executes the created OUTPUT. -/
theorem store_extension_counterexample :
    let loaded := step (initialState [10, 8, 12, 4, 0, 10, 0, 0, 8])
    let stored := step loaded.state
    stored.state.memory 4 = 8 ∧ stored.state.pc = 4 ∧
      (step stored.state).output = some 10 := by
  decide

/-- The imported length-15 wraparound witness executes OUTPUT at cell 14 and
returns to PC 0. Thus the length cap 14 is necessary for the straight-line
termination argument. -/
theorem length15_counterexample_wraps :
    let s := {initialState Formalisation.wraparoundCounterexample with pc := 14}
    (step s).halted = false ∧ (step s).output = some 0 ∧
      (step s).state.pc = 0 := by
  decide

end Formalisation.StraightLineR2S1
