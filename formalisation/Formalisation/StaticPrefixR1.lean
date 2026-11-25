import Formalisation.Machine
import Init.Omega

/-!
# Static sequential prefixes ending in HALT

R1 classifies a reset program whose first `n` memory cells are one-byte
register instructions (opcodes 1 through 7), followed by opcode 0.  The
`n < 16` side condition makes the terminal cell part of the finite machine
memory; later cells, including zero padding, are irrelevant.  Execution uses
the actual wrapped `PC` arithmetic in `Machine.step`.
-/

namespace Formalisation.StaticPrefixR1

/-- A nibble is one of the seven silent, one-byte register opcodes. -/
def isRegisterOpcode (opcode : Nibble) : Prop := 1 ≤ opcode.val ∧ opcode.val ≤ 7

/-- Read a cell `offset` bytes after `start`, using the processor's wrapped
address arithmetic. -/
def cellAfter (memory : Memory) (start : PC) (offset : Nat) : Nibble :=
  memory (pcAdd start offset)

private theorem pcAdd_succ (pc : PC) (offset : Nat) :
    pcAdd (pcAdd pc 1) offset = pcAdd pc (offset + 1) := by
  apply Fin.ext
  simp [pcAdd]
  omega

/-- One safe prefix step preserves memory, emits nothing, does not halt, and
advances one wrapped cell. -/
private theorem step_registerOpcode (state : MachineState)
    (hOpcode : isRegisterOpcode (state.memory state.pc)) :
    (step state).halted = false ∧ (step state).output = none ∧
      (step state).state.memory = state.memory ∧
      (step state).state.pc = pcAdd state.pc 1 := by
  rcases hOpcode with ⟨hLower, hUpper⟩
  have hCases : (state.memory state.pc).val = 1 ∨
      (state.memory state.pc).val = 2 ∨ (state.memory state.pc).val = 3 ∨
      (state.memory state.pc).val = 4 ∨ (state.memory state.pc).val = 5 ∨
      (state.memory state.pc).val = 6 ∨ (state.memory state.pc).val = 7 := by omega
  rcases hCases with h | h | h | h | h | h | h <;>
    simp [step, h]

/-- Execute a finite sequence of register opcodes and then its HALT cell.
This theorem is stated for arbitrary starting state and therefore also covers
all register values. -/
theorem runFuel_registerPrefix_then_halt
    (fuel : Nat) (state : MachineState)
    (hFuel : fuel < 16)
    (hPrefix : ∀ offset, offset < fuel →
      isRegisterOpcode (cellAfter state.memory state.pc offset))
    (hTerminal : (cellAfter state.memory state.pc fuel).val = 0) :
    ∃ finalState, runFuel (fuel + 1) state [] = .halted finalState [] := by
  induction fuel generalizing state with
  | zero =>
      have hOpcode : (state.memory state.pc).val = 0 := by
        simpa [cellAfter, pcAdd] using hTerminal
      exact runFuel_zeroOpcode_halts state 1 (by omega) hOpcode
  | succ fuel ih =>
      have hFirst := hPrefix 0 (by omega)
      have hFirst' : isRegisterOpcode (state.memory state.pc) := by
        simpa [cellAfter, pcAdd] using hFirst
      have hStep := step_registerOpcode state hFirst'
      rcases hStep with ⟨hNotHalted, hNoOutput, hMemory, hPC⟩
      let next := (step state).state
      have hTail : ∀ offset, offset < fuel →
          isRegisterOpcode (cellAfter next.memory next.pc offset) := by
        intro offset hoff
        have h := hPrefix (offset + 1) (by omega)
        simpa [cellAfter, next, hMemory, hPC, pcAdd_succ] using h
      have hEnd : (cellAfter next.memory next.pc fuel).val = 0 := by
        have h := hTerminal
        simpa [cellAfter, next, hMemory, hPC, pcAdd_succ] using h
      obtain ⟨finalState, hRun⟩ := ih next (by omega) hTail hEnd
      refine ⟨finalState, ?_⟩
      simp only [runFuel, hNotHalted, Bool.false_eq_true, ite_false,
        hNoOutput] at hRun ⊢
      simpa [next] using hRun

/-- Exact static predicate for R1 on a reset, zero-padded program.  The
program list may be shorter than 16: `getD` supplies zero padding exactly as
`initialState` does. -/
def MatchesR1 (program : List Nibble) (n : Nat) : Prop :=
  0 < n ∧ n < 16 ∧
  (∀ offset, offset < n → isRegisterOpcode (program.getD offset 0)) ∧
  (program.getD n 0).val = 0

/-- A matching static prefix halts silently in exactly `n + 1` fuel steps.
The `n < 16` bound prevents the terminal zero from aliasing cell zero after
PC wrap; shorter lists are handled by reset zero padding. -/
theorem matchesR1_halts_silently (program : List Nibble) (n : Nat)
    (hMatch : MatchesR1 program n) :
    ∃ finalState, runFuel (n + 1) (initialState program) [] =
      .halted finalState [] := by
  rcases hMatch with ⟨_hNonempty, hBound, hPrefix, hTerminal⟩
  apply runFuel_registerPrefix_then_halt n (initialState program) hBound
  · intro offset hoff
    have hOffset : offset % 16 = offset := Nat.mod_eq_of_lt (by omega)
    simpa [cellAfter, initialState, pcAdd, isRegisterOpcode, hOffset] using hPrefix offset hoff
  · have hOffset : n % 16 = n := Nat.mod_eq_of_lt hBound
    simpa [cellAfter, initialState, pcAdd, hOffset] using hTerminal

/-- The zero-padded vector length is exactly 16 cells; this extensional fact
records the memory model used when the static rule is applied to search
candidates. -/
theorem initialState_reads_zero_padding (program : List Nibble) (cell : PC)
    (hPast : cell.val ≥ program.length) :
    (initialState program).memory cell = 0 := by
  simp [initialState, List.getD, Nat.not_lt.mpr hPast]

end Formalisation.StaticPrefixR1
