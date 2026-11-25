import Formalisation.ZeroOpcodePruning

/-!
# Static non-halting rule for full memory

If all 16 initial memory cells avoid HALT (0) and STORE (11 and 12), memory
never changes and no step halts. The finite register/PC configuration space
then gives an eventual repeated machine state. This rule requires all 16
cells; zero-padded programs shorter than 16 cells contain HALT in memory.
-/

namespace Formalisation

/-- Every memory cell avoids HALT and both STORE instructions. -/
def NoHaltOrStore (memory : Memory) : Prop :=
  ∀ pc : PC, (memory pc).val ≠ 0 ∧ (memory pc).val ≠ 11 ∧ (memory pc).val ≠ 12

/-- The R8 predicate for the actual, zero-padded initial memory. -/
def FullMemoryNoHaltOrStore (program : List Nibble) : Prop :=
  NoHaltOrStore (initialState program).memory

/-- If HALT and STORE are absent from memory, one step preserves memory. -/
theorem step_noHaltOrStore_preserves_memory (state : MachineState)
    (hSafe : NoHaltOrStore state.memory) :
    (step state).state.memory = state.memory := by
  have hOpcode := hSafe state.pc
  unfold step
  split <;> simp_all

/-- No state with HALT absent from its current memory can halt on its next
step. -/
theorem step_noHaltOrStore_never_halts (state : MachineState)
    (hSafe : NoHaltOrStore state.memory) :
    (step state).halted = false := by
  have hOpcode := hSafe state.pc
  unfold step
  split <;> simp_all

/-- The deterministic state trajectory preserves its initial memory. -/
theorem stateAfter_preserves_memory (program : List Nibble)
    (hSafe : FullMemoryNoHaltOrStore program) :
    ∀ n, (stateAfter program n).memory = (initialState program).memory := by
  intro n
  induction n with
  | zero => rfl
  | succ n ih =>
      rw [stateAfter, step_noHaltOrStore_preserves_memory]
      · exact ih
      · rw [ih]
        exact hSafe

/-- The trajectory never executes HALT. -/
theorem stateAfter_never_halts (program : List Nibble)
    (hSafe : FullMemoryNoHaltOrStore program) :
    ∀ n, (step (stateAfter program n)).halted = false := by
  intro n
  apply step_noHaltOrStore_never_halts
  rw [stateAfter_preserves_memory program hSafe n]
  exact hSafe

/-- All configurations with the fixed memory are represented by the finite
product of PC, R0, and R1 values. -/
private def fullMemoryConfigurationCover (memory : Memory) : List MachineState :=
  (List.finRange 16).flatMap fun pc =>
    (List.finRange 16).flatMap fun r0 =>
      (List.finRange 16).map fun r1 =>
        { memory := memory, r0 := r0, r1 := r1, pc := pc }

private theorem finRange_sum_constant (value : Nat) :
    ∀ n, ((List.finRange n).map fun _ => value).sum = n * value := by
  intro n
  induction n with
  | zero => simp [List.finRange_zero]
  | succ n ih =>
      simp only [List.finRange_succ, List.map_cons, List.sum_cons,
        List.map_map, Function.comp_def]
      rw [ih]
      rw [Nat.succ_mul]
      omega

private theorem stateAfter_mem_configurationCover (program : List Nibble)
    (hSafe : FullMemoryNoHaltOrStore program) (n : Nat) :
    stateAfter program n ∈
      fullMemoryConfigurationCover (initialState program).memory := by
  have hMemory := stateAfter_preserves_memory program hSafe n
  rw [fullMemoryConfigurationCover]
  apply List.mem_flatMap.mpr
  refine ⟨(stateAfter program n).pc, List.mem_finRange _, ?_⟩
  apply List.mem_flatMap.mpr
  refine ⟨(stateAfter program n).r0, List.mem_finRange _, ?_⟩
  apply List.mem_map.mpr
  refine ⟨(stateAfter program n).r1, List.mem_finRange _, ?_⟩
  cases hState : stateAfter program n
  simp_all

/-- The full-memory cover has 16^3 configurations: 4096 register/PC states. -/
theorem fullMemoryConfigurationCover_length (memory : Memory) :
    (fullMemoryConfigurationCover memory).length = 4096 := by
  simp only [fullMemoryConfigurationCover, List.length_flatMap,
    List.length_map, List.length_finRange]
  rw [finRange_sum_constant 16 16, finRange_sum_constant 256 16]

/-- With no HALT or STORE in all 16 cells, execution never halts and repeats
a complete state within 4096 transitions. The repeated pair proves eventual
periodicity by determinism. -/
theorem noHaltOrStore_eventuallyRepeats (program : List Nibble)
    (hSafe : FullMemoryNoHaltOrStore program) :
    (∀ n, (step (stateAfter program n)).halted = false) ∧
    ∃ i j, i < j ∧ j ≤ 4096 ∧ stateAfter program i = stateAfter program j := by
  refine ⟨stateAfter_never_halts program hSafe, ?_⟩
  have hRepeat := machine_state_repeats_within_cover program
    (fullMemoryConfigurationCover (initialState program).memory)
    (by
      intro n hn
      exact stateAfter_mem_configurationCover program hSafe n)
  rw [fullMemoryConfigurationCover_length] at hRepeat
  exact hRepeat

end Formalisation
