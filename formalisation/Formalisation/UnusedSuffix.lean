import Formalisation.R1Erasure
import Formalisation.OutputScoreClasses
import Init.Omega

/-!
# Programs with an unused memory suffix

For the concrete prefix `ADD; HALT`, the machine halts before it can inspect
any later memory cell. The tail can therefore range over every possible
assignment without changing the output trace or termination result.
-/

namespace Formalisation

/-- A pattern cell is either unconstrained or restricted to an explicit
finite set of nibble values. -/
inductive NibblePattern where
  | wildcard
  | oneOf (values : List Nibble)
  deriving DecidableEq

/-- A program pattern assigns one constraint to each memory cell. -/
abbrev MemoryPattern := PC → NibblePattern

/-- A memory matches a pattern when each cell satisfies its constraint. -/
def matchesMemoryPattern (pattern : MemoryPattern) (memory : Memory) : Prop :=
  ∀ cell, match pattern cell with
    | .wildcard => True
    | .oneOf values => memory cell ∈ values

/-- A pattern with ADD at entry, HALT in cell 1, and wildcards everywhere
else. -/
def addThenHaltPattern : MemoryPattern := fun cell =>
  if cell.val = 0 then .oneOf [1]
  else if cell.val = 1 then .oneOf [0]
  else .wildcard

/-- A zero opcode at entry halts immediately; every later memory cell is
irrelevant. -/
def entryHaltPattern : MemoryPattern := fun cell =>
  if cell.val = 0 then .oneOf [0] else .wildcard

/-- A wider, still sound family: any one-byte silent opcode at entry, then
HALT, with arbitrary contents in every later cell. -/
def silentThenHaltPattern : MemoryPattern := fun cell =>
  if cell.val = 0 then .oneOf [1, 2, 3, 4, 5, 6, 7]
  else if cell.val = 1 then .oneOf [0]
  else .wildcard

/-- PRINT 0 followed by HALT; all memory from cell 3 onward is irrelevant. -/
def printZeroThenHaltPattern : MemoryPattern := fun cell =>
  if cell.val = 0 then .oneOf [8]
  else if cell.val = 1 then .oneOf [0]
  else if cell.val = 2 then .oneOf [0]
  else .wildcard

/-- The historical Haskell pattern observed for the all-zero tail example:
it also allows two-cell LOAD opcodes 9 and 10 in cell 0. -/
def historicalHaskellPattern : MemoryPattern := fun cell =>
  if cell.val = 0 then .oneOf [1, 2, 3, 4, 5, 6, 9, 10]
  else if cell.val = 1 then .oneOf [0]
  else .wildcard

/-- Run a program memory from reset. -/
def runMemory (fuel : Nat) (memory : Memory) : RunResult :=
  runFuel fuel { memory := memory, r0 := 0, r1 := 0, pc := 0 } []

/-- Every memory matching `entryHaltPattern` halts immediately and emits no
output, given at least one unit of fuel. -/
theorem entryHaltPattern_sound (memory : Memory) (fuel : Nat)
    (hPattern : matchesMemoryPattern entryHaltPattern memory)
    (hFuel : 1 ≤ fuel) :
    ∃ finalState, runMemory fuel memory = .halted finalState [] := by
  have hEntry : memory 0 ∈ ([0] : List Nibble) := by
    simpa [matchesMemoryPattern, entryHaltPattern] using hPattern 0
  have hOpcode : (memory 0).val = 0 := by
    have hEq : memory 0 = (0 : Nibble) := by simpa using hEntry
    have h := congrArg Fin.val hEq
    simpa using h
  exact runFuel_zeroOpcode_halts
    { memory := memory, r0 := 0, r1 := 0, pc := 0 } fuel hFuel hOpcode

/-- Soundness of the wildcard pattern: every matching 16-cell memory halts
without output, regardless of the values in any wildcard cell. -/
theorem addThenHaltPattern_sound (memory : Memory) (fuel : Nat)
    (hPattern : matchesMemoryPattern addThenHaltPattern memory)
    (hFuel : 2 ≤ fuel) :
    ∃ finalState, runMemory fuel memory = .halted finalState [] := by
  have hEntry : memory 0 ∈ ([1] : List Nibble) := by
    simpa [matchesMemoryPattern, addThenHaltPattern] using hPattern 0
  have hHalt : memory 1 ∈ ([0] : List Nibble) := by
    simpa [matchesMemoryPattern, addThenHaltPattern] using hPattern 1
  have hEntryEq : memory 0 = (1 : Nibble) := by simpa using hEntry
  have hHaltEq : memory 1 = (0 : Nibble) := by simpa using hHalt
  have hEntryOpcode : (memory 0).val = 1 := by
    have h := congrArg Fin.val hEntryEq
    simpa using h
  have hHaltOpcode : (memory 1).val = 0 := by
    have h := congrArg Fin.val hHaltEq
    simpa using h
  cases fuel with
  | zero => omega
  | succ fuel =>
      cases fuel with
      | zero => omega
      | succ remaining =>
          simp [runMemory, runFuel, step, pcAdd, hEntryOpcode, hHaltOpcode]

/-- For this machine, opcodes 1 through 7 are one-cell instructions, emit
nothing, do not halt, preserve memory, and advance PC by one. -/
theorem silentOpcode_step (state : MachineState)
    (hOpcode : 1 ≤ (state.memory state.pc).val ∧
      (state.memory state.pc).val ≤ 7) :
    (step state).output = none ∧
    (step state).halted = false ∧
    (step state).state.memory = state.memory ∧
    (step state).state.pc = pcAdd state.pc 1 := by
  simp only [step]
  split <;> simp_all <;> omega

/-- Every program in `silentThenHaltPattern` halts after two steps with no
output. In particular opcode 7 is safe in this context. -/
theorem silentThenHaltPattern_sound (memory : Memory) (fuel : Nat)
    (hPattern : matchesMemoryPattern silentThenHaltPattern memory)
    (hFuel : 2 ≤ fuel) :
    ∃ finalState, runMemory fuel memory = .halted finalState [] := by
  have hEntry : memory 0 ∈ ([1, 2, 3, 4, 5, 6, 7] : List Nibble) := by
    simpa [matchesMemoryPattern, silentThenHaltPattern] using hPattern 0
  have hHalt : memory 1 ∈ ([0] : List Nibble) := by
    simpa [matchesMemoryPattern, silentThenHaltPattern] using hPattern 1
  have hHaltOpcode : (memory 1).val = 0 := by
    have hEq : memory 1 = (0 : Nibble) := by simpa using hHalt
    have h := congrArg Fin.val hEq
    simpa using h
  have hEntryBounds : 1 ≤ (memory 0).val ∧ (memory 0).val ≤ 7 := by
    simp only [List.mem_cons] at hEntry
    simp at hEntry
    rcases hEntry with h | h | h | h | h | h | h <;>
      rw [h] <;> decide
  cases fuel with
  | zero => omega
  | succ fuel =>
      cases fuel with
      | zero => omega
      | succ remaining =>
          have hStep := silentOpcode_step
            ({ memory := memory, r0 := 0, r1 := 0, pc := 0 } : MachineState)
            (by simpa using hEntryBounds)
          have hSecondOpcode :
              ((step ({ memory := memory, r0 := 0, r1 := 0, pc := 0 } : MachineState)).state.memory
                (step ({ memory := memory, r0 := 0, r1 := 0, pc := 0 } : MachineState)).state.pc).val = 0 := by
            rw [hStep.2.2.1, hStep.2.2.2]
            simpa [pcAdd] using hHaltOpcode
          obtain ⟨finalState, hHalted⟩ :=
            runFuel_zeroOpcode_halts
              (step ({ memory := memory, r0 := 0, r1 := 0, pc := 0 } : MachineState)).state
              (remaining + 1) (by omega) hSecondOpcode
          refine ⟨finalState, ?_⟩
          change runFuel (remaining + 2)
            ({ memory := memory, r0 := 0, r1 := 0, pc := 0 } : MachineState) [] =
              .halted finalState []
          rw [runFuel]
          simp only [hStep.2.1, hStep.1]
          exact hHalted

/-- The PRINT-zero/HALT family emits exactly one character for every choice
of cells 3 through 15. -/
theorem printZeroThenHaltPattern_sound (memory : Memory)
    (hPattern : matchesMemoryPattern printZeroThenHaltPattern memory) :
    ∃ finalState, runMemory 3 memory = .halted finalState [0] := by
  have h0 : memory 0 = (8 : Nibble) := by
    have h := hPattern 0
    simpa [matchesMemoryPattern, printZeroThenHaltPattern] using h
  have h1 : memory 1 = (0 : Nibble) := by
    have h := hPattern 1
    simpa [matchesMemoryPattern, printZeroThenHaltPattern] using h
  have h2 : memory 2 = (0 : Nibble) := by
    have h := hPattern 2
    simpa [matchesMemoryPattern, printZeroThenHaltPattern] using h
  have h0v : (memory (0 : PC)).val = 8 := by rw [h0]; decide
  let initial : MachineState := { memory := memory, r0 := 0, r1 := 0, pc := 0 }
  have hPrint : step initial = ⟨{ initial with pc := 2 }, false, some 0⟩ := by
    simp [initial, step, pcAdd, h0v, h1]
  have hHaltedTail : runFuel 2 ({ initial with pc := 2 } : MachineState) [0] =
      .halted ({ initial with pc := 3 } : MachineState) [0] := by
    simp [runFuel, step, pcAdd, initial, h2]
  refine ⟨{ initial with pc := 3 }, ?_⟩
  change runFuel 3 initial [] = .halted { initial with pc := 3 } [0]
  rw [runFuel, hPrint]
  exact hHaltedTail

/-- LOAD R0 and LOAD R1 are sound substitutes in this observed shape: each
consumes the same two cells, the loaded register is never read, PRINT emits
the same operand, and HALT follows. The arbitrary suffix is never fetched. -/
theorem loadRegisterChoice_outputTrace
    (opcode value : Nibble) (tail : List Nibble)
    (hOpcode : opcode.val = 9 ∨ opcode.val = 10)
    (hTwoDigit : 10 ≤ value.val) :
    R1Erasure.outputTraceFuel step 4
      (initialState ([opcode, 0, 8, value, 0] ++ tail)) = [value] ∧
    (∃ finalState,
      runFuel 3 (initialState ([opcode, 0, 8, value, 0] ++ tail)) [] =
        .halted finalState [value]) ∧
    outputCharacterScore [value] = 2 := by
  rcases hOpcode with h9 | h10
  · have hOpcodeEq : opcode = (9 : Nibble) := Fin.ext h9
    have hPC3 : (3 : PC).val = 3 := by decide
    have hPC4 : (4 : PC).val = 4 := by decide
    have hVal8 : (8 : Nibble).val = 8 := by decide
    have hVal9 : (9 : Nibble).val = 9 := by decide
    constructor
    · simp [R1Erasure.outputTraceFuel, step, initialState, pcAdd,
        hOpcodeEq, hVal8, hVal9, hPC3, hPC4]
    · constructor
      · simp [runFuel, step, initialState, pcAdd,
          hOpcodeEq, hVal8, hVal9, hPC3, hPC4]
      · exact lengthTwo_winner_trace_score value hTwoDigit
  · have hOpcodeEq : opcode = (10 : Nibble) := Fin.ext h10
    have hPC3 : (3 : PC).val = 3 := by decide
    have hPC4 : (4 : PC).val = 4 := by decide
    have hVal8 : (8 : Nibble).val = 8 := by decide
    have hVal10 : (10 : Nibble).val = 10 := by decide
    constructor
    · simp [R1Erasure.outputTraceFuel, step, initialState, pcAdd,
        hOpcodeEq, hVal8, hVal10, hPC3, hPC4]
    · constructor
      · simp [runFuel, step, initialState, pcAdd,
          hOpcodeEq, hVal8, hVal10, hPC3, hPC4]
      · exact lengthTwo_winner_trace_score value hTwoDigit

/-- A pattern can be returned by a sound generalizer only together with a
proof that every matching memory halts with the same output trace. -/
structure SoundMemoryPattern where
  pattern : MemoryPattern
  output : List Nibble
  sound : ∀ memory, matchesMemoryPattern pattern memory →
    ∃ finalState, runMemory 2 memory = .halted finalState output

/-- The certified generalization of ADD followed by HALT. Every nibble after
the first two is a genuine wildcard because the soundness proof covers all
matching memories. -/
def addThenHaltCertifiedPattern : SoundMemoryPattern where
  pattern := addThenHaltPattern
  output := []
  sound := by
    intro memory hPattern
    exact addThenHaltPattern_sound memory 2 hPattern (by omega)

/-- The broader certified family including NOP (opcode 7). -/
def silentThenHaltCertifiedPattern : SoundMemoryPattern where
  pattern := silentThenHaltPattern
  output := []
  sound := by
    intro memory hPattern
    exact silentThenHaltPattern_sound memory 2 hPattern (by omega)

/-- Counterexample to the historical Haskell generalization: it matches a
program that executes LOAD R0, then reaches the wildcard tail and prints 15.
The seed `[1, 0, ...]` emits nothing. -/
theorem historicalHaskellPattern_unsound :
    matchesMemoryPattern historicalHaskellPattern
      (initialState ([9, 0, 8, 15, 0] : List Nibble)).memory ∧
    R1Erasure.outputTraceFuel step 4
      (initialState ([9, 0, 8, 15, 0] : List Nibble)) = [15] ∧
    R1Erasure.outputTraceFuel step 4
      (initialState ([1, 0, 0, 0, 0] : List Nibble)) = [] := by
  have hMatches : matchesMemoryPattern historicalHaskellPattern
      (initialState ([9, 0, 8, 15, 0] : List Nibble)).memory := by
    intro cell
    by_cases hZero : cell.val = 0
    · simp [historicalHaskellPattern, hZero, initialState]
    · by_cases hOne : cell.val = 1
      · simp [historicalHaskellPattern, hOne, initialState]
      · simp [historicalHaskellPattern, hZero, hOne]
  refine ⟨hMatches, ?_, ?_⟩ <;> decide

/-- Any memory suffix after `[ADD, HALT]` is irrelevant: from reset, the
program halts after two instructions and emits nothing, for any fuel of at
least two steps. -/
theorem addThenHalt_suffix_irrelevant (tail : List Nibble) (fuel : Nat)
    (hFuel : 2 ≤ fuel) :
    ∃ finalState,
      runFuel fuel (initialState ([1, 0] ++ tail)) [] = .halted finalState [] := by
  cases fuel with
  | zero => omega
  | succ fuel =>
      cases fuel with
      | zero => omega
      | succ remaining =>
          simp [runFuel, step, initialState, pcAdd]

/-- In particular, changing all eight final nibbles (or any longer suffix)
cannot change the observed result for this fixed two-instruction prefix. -/
theorem addThenHalt_eightNibble_suffix_same
    (left right : List Nibble) (fuel : Nat) (hFuel : 2 ≤ fuel) :
    (∃ finalState,
      runFuel fuel (initialState ([1, 0] ++ left)) [] = .halted finalState []) ∧
    (∃ finalState,
      runFuel fuel (initialState ([1, 0] ++ right)) [] = .halted finalState []) := by
  exact ⟨addThenHalt_suffix_irrelevant left fuel hFuel,
    addThenHalt_suffix_irrelevant right fuel hFuel⟩

end Formalisation
