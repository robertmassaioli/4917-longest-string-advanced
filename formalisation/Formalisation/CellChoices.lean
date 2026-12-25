import Formalisation.OutputScoreClasses

/-!
# Soundness of the cell-choice generalizer

`i4917_candidate_cell_choices` in `c-impl/src/machine.cpp` runs one program,
records how each starting value is used, and reports which other values every
cell could start with. This module models that analysis and proves it sound:
any combination of allowed values gives a program that ends the same way, after
the same number of steps, printing the same number of characters.

The proof relates the original run to the variant's run and shows that every
instruction preserves the relation. The section headings name each idea the
generalizer uses and the theorem that justifies it.
-/

namespace Formalisation.CellChoices

/-! ## The analysis -/

/-- One way in which a run can use a starting value or a register. -/
inductive Item where
  | fetched (cell : PC)   -- the starting value is executed as an opcode
  | printed (cell : PC)   -- the starting value is printed by OUTPUT
  | read (cell : PC)      -- the starting value is any other instruction's operand
  | loadedR0 (cell : PC)  -- the starting value is loaded into R0
  | loadedR1 (cell : PC)  -- the starting value is loaded into R1
  | r0                    -- R0 reaches a store or a conditional jump
  | r1                    -- so does R1, directly or after being added to R0

abbrev Use := Item → Bool

/-- What the analysis remembers between instructions. -/
structure Context where
  /-- Cells that no longer hold their starting value. -/
  overwritten : PC → Bool
  /-- Whether R1 has been added to or subtracted from the current R0. -/
  mixed : Bool

def Context.start : Context := ⟨fun _ => false, false⟩

def usesR0 (op : Nat) : Bool := op == 11 || op == 14 || op == 15

/-- The uses made by the instruction about to run. -/
def uses (s : MachineState) (ctx : Context) : Use
  | .fetched c => c == s.pc && !ctx.overwritten c
  | .printed c => (s.memory s.pc).val == 8 && c == pcAdd s.pc 1 && !ctx.overwritten c
  | .read c => decide (8 < (s.memory s.pc).val) && c == pcAdd s.pc 1 && !ctx.overwritten c
  | .loadedR0 c => (s.memory s.pc).val == 9 && c == s.memory (pcAdd s.pc 1) && !ctx.overwritten c
  | .loadedR1 c => (s.memory s.pc).val == 10 && c == s.memory (pcAdd s.pc 1) && !ctx.overwritten c
  | .r0 => usesR0 (s.memory s.pc).val
  | .r1 => (s.memory s.pc).val == 12 || (usesR0 (s.memory s.pc).val && ctx.mixed)

def mixedAfter (op : Nat) (mixed : Bool) : Bool :=
  if op = 1 ∨ op = 2 then true else if op = 9 then false else mixed

/-- The context after the instruction about to run. -/
def Context.next (ctx : Context) (s : MachineState) : Context where
  overwritten := fun c => ctx.overwritten c ||
    (((s.memory s.pc).val == 11 || (s.memory s.pc).val == 12) && c == s.memory (pcAdd s.pc 1))
  mixed := mixedAfter (s.memory s.pc).val ctx.mixed

/-- All uses made in at most `fuel` steps, stopping at HALT. -/
def analyse : Nat → MachineState → Context → Use
  | 0, _, _ => fun _ => false
  | fuel + 1, s, ctx => fun item =>
      uses s ctx item ||
        (!(step s).halted && analyse fuel (step s).state (ctx.next s) item)

/-- One-cell opcodes that change nothing but a register that is never used. -/
def oneCell (u : Use) (op : Nat) : Bool :=
  op == 7 || (!u .r0 && (op == 1 || op == 2 || op == 3 || op == 5)) ||
    (!u .r1 && (op == 4 || op == 6))

/-- Two-cell opcodes that change nothing but a register that is never used. -/
def twoCell (u : Use) (op : Nat) : Bool :=
  (!u .r0 && op == 9) || (!u .r1 && op == 10)

/-- Whether a cell's starting value matters as data. Loading it into a register
that is never used does not count. -/
def readAsData (u : Use) (cell : PC) : Bool :=
  u (.read cell) || (u .r0 && u (.loadedR0 cell)) || (u .r1 && u (.loadedR1 cell))

/-- Whether `cell`, which starts as `original`, may start as `value` instead. -/
def allowed (u : Use) (cell : PC) (original value : Nibble) : Bool :=
  if readAsData u cell || (u (.fetched cell) && u (.printed cell)) then value == original
  else if u (.fetched cell) then
    if oneCell u original.val then oneCell u value.val
    else if twoCell u original.val then twoCell u value.val
    else value == original
  else if u (.printed cell) then decide (value.val < 10) == decide (original.val < 10)
  else true

/-- Every cell of `variant` starts with a value allowed for `program`. -/
def Allowed (u : Use) (program variant : Memory) : Prop :=
  ∀ cell, allowed u cell (program cell) (variant cell) = true

/-- The original value is always allowed. -/
theorem allowed_original (u : Use) (cell : PC) (value : Nibble) :
    allowed u cell value value = true := by
  unfold allowed
  split
  · simp
  · split
    · split
      · assumption
      · split
        · assumption
        · simp
    · split <;> simp

/-! ## The relation between the two runs -/

/-- The variant's machine matches the original's wherever it can matter. -/
structure Related (u : Use) (program variant : Memory) (ctx : Context)
    (s t : MachineState) : Prop where
  pc : t.pc = s.pc
  untouched : ∀ c, ctx.overwritten c = false → s.memory c = program c ∧ t.memory c = variant c
  overwritten : ∀ c, ctx.overwritten c = true → t.memory c = s.memory c
  r1 : u .r1 = true → t.r1 = s.r1
  r0 : u .r0 = true → (ctx.mixed = true → u .r1 = true) → t.r0 = s.r0

def Covers (big small : Use) : Prop := ∀ item, small item = true → big item = true

section Step

variable {u : Use} {program variant : Memory} {ctx : Context} {s t : MachineState}

/-- **Fixed data.** A starting value read as data is the same in both runs. -/
theorem data_same (hAllowed : Allowed u program variant)
    (hRel : Related u program variant ctx s t) (c : PC)
    (hData : ctx.overwritten c = false → readAsData u c = true) :
    t.memory c = s.memory c := by
  cases hOver : ctx.overwritten c with
  | true => exact hRel.overwritten c hOver
  | false =>
      obtain ⟨hs, ht⟩ := hRel.untouched c hOver
      have h := hAllowed c
      simp only [allowed, hData hOver, Bool.true_or, ite_true, beq_iff_eq] at h
      rw [hs, ht, h]

theorem operand_same (hAllowed : Allowed u program variant)
    (hRel : Related u program variant ctx s t) (hCovers : Covers u (uses s ctx))
    (hOp : 8 < (s.memory s.pc).val) :
    t.memory (pcAdd s.pc 1) = s.memory (pcAdd s.pc 1) := by
  refine data_same hAllowed hRel _ fun hOver => ?_
  have h := hCovers (.read (pcAdd s.pc 1)) (by simp [uses, hOp, hOver])
  simp [readAsData, h]

/-- **Printed digits.** The operand of OUTPUT keeps its number of digits. -/
theorem printed_same_class (hAllowed : Allowed u program variant)
    (hRel : Related u program variant ctx s t) (hCovers : Covers u (uses s ctx))
    (hOp : (s.memory s.pc).val = 8) :
    sameOutputScoreClass (s.memory (pcAdd s.pc 1)) (t.memory (pcAdd s.pc 1)) := by
  cases hOver : ctx.overwritten (pcAdd s.pc 1) with
  | true => rw [hRel.overwritten _ hOver]; exact Iff.rfl
  | false =>
      obtain ⟨hs, ht⟩ := hRel.untouched _ hOver
      have hPrinted := hCovers (.printed (pcAdd s.pc 1)) (by simp [uses, hOp, hOver])
      have h := hAllowed (pcAdd s.pc 1)
      rw [hs, ht]
      cases hFixed : readAsData u (pcAdd s.pc 1) || u (.fetched (pcAdd s.pc 1)) with
      | true =>
          have hEq : variant (pcAdd s.pc 1) = program (pcAdd s.pc 1) := by
            simp only [allowed, hPrinted, Bool.and_true, hFixed, ite_true, beq_iff_eq] at h
            exact h
          rw [hEq]; exact Iff.rfl
      | false =>
          simp only [Bool.or_eq_false_iff] at hFixed
          simp only [allowed, hPrinted, hFixed.1, hFixed.2, Bool.and_true, Bool.or_self,
            Bool.false_eq_true, ite_false, ite_true, beq_iff_eq, decide_eq_decide] at h
          exact h.symm

/-- **Executed cells.** Both runs execute the same opcode, or two opcodes that
differ only in what they do to registers that are never used. -/
theorem opcode_related (hAllowed : Allowed u program variant)
    (hRel : Related u program variant ctx s t) (hCovers : Covers u (uses s ctx)) :
    t.memory t.pc = s.memory s.pc ∨
    (oneCell u (s.memory s.pc).val = true ∧ oneCell u (t.memory t.pc).val = true) ∨
    (twoCell u (s.memory s.pc).val = true ∧ twoCell u (t.memory t.pc).val = true) := by
  rw [hRel.pc]
  cases hOver : ctx.overwritten s.pc with
  | true => exact .inl (hRel.overwritten _ hOver)
  | false =>
      obtain ⟨hs, ht⟩ := hRel.untouched _ hOver
      have hFetched := hCovers (.fetched s.pc) (by simp [uses, hOver])
      have h := hAllowed s.pc
      rw [hs, ht]
      cases hData : readAsData u s.pc || u (.printed s.pc) with
      | true =>
          simp only [allowed, hFetched, Bool.true_and, hData, ite_true, beq_iff_eq] at h
          exact .inl h
      | false =>
          simp only [allowed, hFetched, Bool.true_and, hData, Bool.false_eq_true, ite_false,
            ite_true] at h
          split at h
          · exact .inr (.inl ⟨by assumption, h⟩)
          · split at h
            · exact .inr (.inr ⟨by assumption, h⟩)
            · exact .inl (by simpa using h)

/-- **Swapping one-cell operations.** An operation that only changes unused
registers moves to the next cell and changes nothing else that matters. R0 and
R1 need only be preserved when they are used; ADD and SUB count as changing R0
alone. -/
theorem oneCell_step (u : Use) (m : MachineState)
    (hOp : oneCell u (m.memory m.pc).val = true) :
    (step m).halted = false ∧ (step m).output = none ∧
    (step m).state.memory = m.memory ∧ (step m).state.pc = pcAdd m.pc 1 ∧
    (u .r0 = true → (step m).state.r0 = m.r0) ∧
    (u .r1 = true → (step m).state.r1 = m.r1) := by
  simp only [oneCell, Bool.or_eq_true, Bool.and_eq_true, Bool.not_eq_true', beq_iff_eq] at hOp
  rcases hOp with (h | ⟨hr, ((h | h) | h) | h⟩) | ⟨hr, h | h⟩ <;> simp_all [step]

/-- **Swapping loads.** LOAD R0 and LOAD R1 both occupy two cells, so they can
replace each other when neither register is used. -/
theorem twoCell_step (u : Use) (m : MachineState)
    (hOp : twoCell u (m.memory m.pc).val = true) :
    (step m).halted = false ∧ (step m).output = none ∧
    (step m).state.memory = m.memory ∧ (step m).state.pc = pcAdd m.pc 2 ∧
    (u .r0 = true → (step m).state.r0 = m.r0) ∧
    (u .r1 = true → (step m).state.r1 = m.r1) := by
  simp only [twoCell, Bool.or_eq_true, Bool.and_eq_true, Bool.not_eq_true', beq_iff_eq] at hOp
  rcases hOp with ⟨hr, h⟩ | ⟨hr, h⟩ <;> simp_all [step]

/-- Two outputs that print the same number of characters, or no output twice. -/
inductive OutputRelated : Option Nibble → Option Nibble → Prop where
  | none : OutputRelated none none
  | some {a b : Nibble} : sameOutputScoreClass a b → OutputRelated (some a) (some b)

/-- If neither run writes memory, the memory part of the relation carries over. -/
theorem Related.of_silent (hRel : Related u program variant ctx s t) {s' t' : MachineState}
    (hNoStore : (s.memory s.pc).val ≠ 11 ∧ (s.memory s.pc).val ≠ 12)
    (hs : s'.memory = s.memory) (ht : t'.memory = t.memory) (hpc : t'.pc = s'.pc)
    (h1 : u .r1 = true → t'.r1 = s'.r1)
    (h0 : u .r0 = true → (mixedAfter (s.memory s.pc).val ctx.mixed = true → u .r1 = true) →
      t'.r0 = s'.r0) :
    Related u program variant (ctx.next s) s' t' where
  pc := hpc
  untouched c hc := by
    rw [hs, ht]; exact hRel.untouched c (by simpa [Context.next, hNoStore.1, hNoStore.2] using hc)
  overwritten c hc := by
    rw [hs, ht]; exact hRel.overwritten c (by simpa [Context.next, hNoStore.1, hNoStore.2] using hc)
  r1 := h1
  r0 := h0

/-- **Stores.** Storing the same value in the same cell of both runs keeps them
related, and that cell's starting value stops mattering from then on. -/
theorem Related.of_store (hRel : Related u program variant ctx s t) {s' t' : MachineState}
    (value : Nibble) (hStore : (s.memory s.pc).val = 11 ∨ (s.memory s.pc).val = 12)
    (hs : s'.memory = writeMemory s.memory (s.memory (pcAdd s.pc 1)) value)
    (ht : t'.memory = writeMemory t.memory (s.memory (pcAdd s.pc 1)) value)
    (hpc : t'.pc = s'.pc) (h1 : t'.r1 = t.r1 ∧ s'.r1 = s.r1) (h0 : t'.r0 = t.r0 ∧ s'.r0 = s.r0) :
    Related u program variant (ctx.next s) s' t' where
  pc := hpc
  untouched c hc := by
    have hc' : ctx.overwritten c = false ∧ c ≠ s.memory (pcAdd s.pc 1) := by
      rcases hStore with h | h <;> simpa [Context.next, h] using hc
    rw [hs, ht]
    simp only [writeMemory, hc'.2, ite_false]
    exact hRel.untouched c hc'.1
  overwritten c hc := by
    rw [hs, ht]
    by_cases hCell : c = s.memory (pcAdd s.pc 1)
    · simp [writeMemory, hCell]
    · have : ctx.overwritten c = true := by
        rcases hStore with h | h <;> simpa [Context.next, h, hCell] using hc
      simp only [writeMemory, hCell, ite_false]
      exact hRel.overwritten c this
  r1 h := by rw [h1.1, h1.2]; exact hRel.r1 h
  r0 h hm := by
    rw [h0.1, h0.2]
    refine hRel.r0 h fun hMixed => hm ?_
    rcases hStore with h' | h' <;> simp [Context.next, mixedAfter, h', hMixed]

/-- **One instruction.** Related machines stay related, halt together, and print
the same number of characters. -/
theorem step_related (hAllowed : Allowed u program variant)
    (hRel : Related u program variant ctx s t) (hCovers : Covers u (uses s ctx)) :
    (step t).halted = (step s).halted ∧
    OutputRelated (step s).output (step t).output ∧
    Related u program variant (ctx.next s) (step s).state (step t).state := by
  rcases opcode_related hAllowed hRel hCovers with hOp | ⟨hs, ht⟩ | ⟨hs, ht⟩
  · have hOperand := operand_same hAllowed hRel hCovers
    have hPrinted := printed_same_class hAllowed hRel hCovers
    have hUse0 : usesR0 (s.memory s.pc).val = true → t.r0 = s.r0 := fun h =>
      hRel.r0 (hCovers .r0 h) fun hm => hCovers .r1 (by simp [uses, h, hm])
    have hUse1 : (s.memory s.pc).val = 12 → t.r1 = s.r1 := fun h =>
      hRel.r1 (hCovers .r1 (by simp [uses, h]))
    have hLoad0 : (s.memory s.pc).val = 9 → u .r0 = true →
        t.memory (s.memory (pcAdd s.pc 1)) = s.memory (s.memory (pcAdd s.pc 1)) := fun h hr =>
      data_same hAllowed hRel _ fun hOver => by
        have := hCovers (.loadedR0 (s.memory (pcAdd s.pc 1))) (by simp [uses, h, hOver])
        simp [readAsData, hr, this]
    have hLoad1 : (s.memory s.pc).val = 10 → u .r1 = true →
        t.memory (s.memory (pcAdd s.pc 1)) = s.memory (s.memory (pcAdd s.pc 1)) := fun h hr =>
      data_same hAllowed hRel _ fun hOver => by
        have := hCovers (.loadedR1 (s.memory (pcAdd s.pc 1))) (by simp [uses, h, hOver])
        simp [readAsData, hr, this]
    have hPc := hRel.pc
    have hr1 := hRel.r1
    have hr0 := hRel.r0
    have hCases : ∀ n < 16, (s.memory s.pc).val = n →
        (step t).halted = (step s).halted ∧
        OutputRelated (step s).output (step t).output ∧
        Related u program variant (ctx.next s) (step s).state (step t).state := by
      intro n hn h
      have h' : (t.memory s.pc).val = n := by rw [← hPc, hOp, h]
      rw [h] at hOperand hPrinted hUse0 hUse1 hLoad0 hLoad1
      match n, hn with
      | 0, _ | 3, _ | 4, _ | 5, _ | 6, _ | 7, _ =>
          refine ⟨by simp [step, hPc, h, h'], by simpa [step, hPc, h, h'] using .none, ?_⟩
          apply hRel.of_silent <;> simp_all [step, mixedAfter]
      | 1, _ | 2, _ =>
          refine ⟨by simp [step, hPc, h, h'], by simpa [step, hPc, h, h'] using .none, ?_⟩
          apply hRel.of_silent <;> simp_all [step, mixedAfter]
      | 8, _ =>
          refine ⟨by simp [step, hPc, h, h'],
            by simpa [step, hPc, h, h'] using .some (hPrinted rfl), ?_⟩
          apply hRel.of_silent <;> simp_all [step, mixedAfter]
      | 9, _ =>
          have hO := hOperand (by omega)
          refine ⟨by simp [step, hPc, h, h'], by simpa [step, hPc, h, h'] using .none, ?_⟩
          apply hRel.of_silent <;> simp_all [step, mixedAfter]
      | 10, _ =>
          have hO := hOperand (by omega)
          refine ⟨by simp [step, hPc, h, h'], by simpa [step, hPc, h, h'] using .none, ?_⟩
          apply hRel.of_silent <;> simp_all [step, mixedAfter]
      | 11, _ =>
          have hO := hOperand (by omega)
          have hR := hUse0 rfl
          refine ⟨by simp [step, hPc, h, h'], by simpa [step, hPc, h, h'] using .none, ?_⟩
          exact hRel.of_store s.r0 (.inl h) (by simp [step, h]) (by simp [step, hPc, h', hO, hR])
            (by simp [step, hPc, h, h']) (by simp [step, hPc, h, h']) (by simp [step, hPc, h, h'])
      | 12, _ =>
          have hO := hOperand (by omega)
          have hR := hUse1 rfl
          refine ⟨by simp [step, hPc, h, h'], by simpa [step, hPc, h, h'] using .none, ?_⟩
          exact hRel.of_store s.r1 (.inr h) (by simp [step, h]) (by simp [step, hPc, h', hO, hR])
            (by simp [step, hPc, h, h']) (by simp [step, hPc, h, h']) (by simp [step, hPc, h, h'])
      | 13, _ =>
          have hO := hOperand (by omega)
          refine ⟨by simp [step, hPc, h, h'], by simpa [step, hPc, h, h'] using .none, ?_⟩
          apply hRel.of_silent <;> simp_all [step, mixedAfter]
      | 14, _ | 15, _ =>
          have hO := hOperand (by omega)
          have hR := hUse0 rfl
          refine ⟨by simp [step, hPc, h, h'], by simpa [step, hPc, h, h'] using .none, ?_⟩
          apply hRel.of_silent <;> simp_all [step, mixedAfter]
      | n + 16, hn => exact absurd hn (by omega)
    exact hCases _ (s.memory s.pc).isLt rfl
  · obtain ⟨hh, ho, hm, hp, h0, h1⟩ := oneCell_step u s hs
    obtain ⟨hh', ho', hm', hp', h0', h1'⟩ := oneCell_step u t ht
    refine ⟨by rw [hh, hh'], by rw [ho, ho']; exact .none, ?_⟩
    refine hRel.of_silent ?_ hm hm' (by rw [hp, hp', hRel.pc])
      (fun h => by rw [h1 h, h1' h]; exact hRel.r1 h) fun h hMix => ?_
    · constructor <;> intro h <;> simp [oneCell, h] at hs
    · rw [h0 h, h0' h]
      refine hRel.r0 h fun hm => hMix ?_
      have : (s.memory s.pc).val ≠ 9 := by intro h9; simp [oneCell, h9] at hs
      simp [mixedAfter, this, hm]
  · obtain ⟨hh, ho, hm, hp, h0, h1⟩ := twoCell_step u s hs
    obtain ⟨hh', ho', hm', hp', h0', h1'⟩ := twoCell_step u t ht
    refine ⟨by rw [hh, hh'], by rw [ho, ho']; exact .none, ?_⟩
    refine hRel.of_silent ?_ hm hm' (by rw [hp, hp', hRel.pc])
      (fun h => by rw [h1 h, h1' h]; exact hRel.r1 h) fun h hMix => ?_
    · constructor <;> intro h <;> simp [twoCell, h] at hs
    · rw [h0 h, h0' h]
      refine hRel.r0 h fun hm => hMix ?_
      have : (s.memory s.pc).val ≠ 9 := by intro h9; simp [twoCell, h9, h] at hs
      simp [mixedAfter, this, hm]

end Step

/-! ## Whole runs -/

def reset (memory : Memory) : MachineState := ⟨memory, 0, 0, 0⟩

def isHalted : RunResult → Bool
  | .halted _ _ => true
  | .outOfFuel _ _ => false

/-- Characters printed so far. -/
def charactersPrinted : RunResult → Nat
  | .halted _ out => outputCharacterScore out
  | .outOfFuel _ out => outputCharacterScore out

/-- The uses found in the first `fuel` steps of a program. -/
def programUse (fuel : Nat) (program : Memory) : Use :=
  analyse fuel (reset program) Context.start

theorem Covers.trans {a b c : Use} (hab : Covers a b) (hbc : Covers b c) : Covers a c :=
  fun item h => hab item (hbc item h)

theorem reset_related (u : Use) (program variant : Memory) :
    Related u program variant Context.start (reset program) (reset variant) :=
  ⟨rfl, fun _ _ => ⟨rfl, rfl⟩, fun _ h => by simp [Context.start] at h, fun _ => rfl, fun _ _ => rfl⟩

/-- Related machines run in step: at any point both have halted or neither has,
and they have printed the same number of characters. -/
theorem run_related {u : Use} {program variant : Memory} (hAllowed : Allowed u program variant)
    (fuel : Nat) (s t : MachineState) (ctx : Context) (a b : List Nibble)
    (hRel : Related u program variant ctx s t) (hCovers : Covers u (analyse fuel s ctx))
    (hOut : outputCharacterScore b = outputCharacterScore a) :
    isHalted (runFuel fuel t b) = isHalted (runFuel fuel s a) ∧
    charactersPrinted (runFuel fuel t b) = charactersPrinted (runFuel fuel s a) := by
  induction fuel generalizing s t ctx a b with
  | zero => exact ⟨rfl, hOut⟩
  | succ fuel ih =>
      have hNow : Covers u (uses s ctx) := fun item h => hCovers item (by simp [analyse, h])
      obtain ⟨hHalt, hOutput, hNext⟩ := step_related hAllowed hRel hNow
      have hOut' : outputCharacterScore
            (match (step t).output with | none => b | some v => v :: b) =
          outputCharacterScore (match (step s).output with | none => a | some v => v :: a) := by
        revert hOutput
        generalize (step s).output = x
        generalize (step t).output = y
        intro hOutput
        cases hOutput with
        | none => exact hOut
        | some h =>
            have := (decimalCharacterCount_eq_iff_sameOutputScoreClass _ _).2 h
            simp only [outputCharacterScore, List.map_cons, List.sum_cons] at hOut ⊢
            omega
      simp only [runFuel, hHalt]
      cases hs : (step s).halted with
      | true => exact ⟨rfl, hOut'⟩
      | false =>
          simp only [Bool.false_eq_true, ite_false]
          exact ih _ _ _ _ _ hNext (fun item h => hCovers item (by simp [analyse, hs, h])) hOut'

/-- A longer analysis finds at least as much. -/
theorem analyse_mono {k n : Nat} (hkn : k ≤ n) (s : MachineState) (ctx : Context) :
    Covers (analyse n s ctx) (analyse k s ctx) := by
  induction k generalizing n s ctx with
  | zero => intro item h; simp [analyse] at h
  | succ k ih =>
      obtain ⟨n, rfl⟩ : ∃ m, n = m + 1 := ⟨n - 1, by omega⟩
      intro item h
      simp only [analyse, Bool.or_eq_true, Bool.and_eq_true] at h ⊢
      exact h.imp id fun ⟨hh, hr⟩ => ⟨hh, ih (by omega) _ _ item hr⟩

/-- **Combining choices, for programs that halt.** Choose any allowed value for
every cell at once. The variant halts after exactly as many steps and prints
exactly as many characters. -/
theorem halting_sound (program variant : Memory) (n : Nat)
    (hHalts : isHalted (runFuel n (reset program) []) = true)
    (hAllowed : Allowed (programUse n program) program variant) :
    isHalted (runFuel n (reset variant) []) = true ∧
    charactersPrinted (runFuel n (reset variant) []) =
      charactersPrinted (runFuel n (reset program) []) ∧
    ∀ k ≤ n, isHalted (runFuel k (reset variant) []) = isHalted (runFuel k (reset program) []) := by
  have run := fun k (hk : k ≤ n) => run_related hAllowed k _ _ Context.start [] []
    (reset_related _ program variant) (analyse_mono hk _ _) rfl
  exact ⟨by rw [(run n (Nat.le_refl n)).1, hHalts], (run n (Nat.le_refl n)).2, fun k hk => (run k hk).1⟩

/-! ## Programs that loop

A loop runs for ever, but only a finite part of it is analysed. Two full laps
are enough. One is not: R1 can be added to R0 late in the first lap and matter
early in the second; see `one_lap_is_not_enough`. -/

def stateAfter : Nat → MachineState → MachineState
  | 0, s => s
  | k + 1, s => stateAfter k (step s).state

def contextAfter : Nat → MachineState → Context → Context
  | 0, _, ctx => ctx
  | k + 1, s, ctx => contextAfter k (step s).state (ctx.next s)

theorem stateAfter_add (a b : Nat) (s : MachineState) :
    stateAfter (a + b) s = stateAfter b (stateAfter a s) := by
  induction a generalizing s with
  | zero => simp [stateAfter]
  | succ a ih => rw [Nat.succ_add]; exact ih _

theorem contextAfter_add (a b : Nat) (s : MachineState) (ctx : Context) :
    contextAfter (a + b) s ctx = contextAfter b (stateAfter a s) (contextAfter a s ctx) := by
  induction a generalizing s ctx with
  | zero => simp [stateAfter, contextAfter]
  | succ a ih => rw [Nat.succ_add]; exact ih _ _

theorem contextAfter_overwritten (k : Nat) (s : MachineState) (ctx : Context) (c : PC)
    (h : ctx.overwritten c = true) : (contextAfter k s ctx).overwritten c = true := by
  induction k generalizing s ctx with
  | zero => exact h
  | succ k ih => exact ih _ _ (by simp [Context.next, h])

/-- One lap either leaves the "R0 includes R1" flag alone or sets it to a value
that does not depend on how the lap began. -/
theorem lap_mixed (k : Nat) (s : MachineState) :
    (∀ ctx, (contextAfter k s ctx).mixed = ctx.mixed) ∨
    ∃ b, ∀ ctx, (contextAfter k s ctx).mixed = b := by
  induction k generalizing s with
  | zero => exact .inl fun _ => rfl
  | succ k ih =>
      rcases ih (step s).state with h | ⟨b, h⟩
      · by_cases hAdd : (s.memory s.pc).val = 1 ∨ (s.memory s.pc).val = 2
        · exact .inr ⟨true, fun ctx => by simp [contextAfter, h, Context.next, mixedAfter, hAdd]⟩
        · by_cases hLoad : (s.memory s.pc).val = 9
          · exact .inr ⟨false, fun ctx => by simp [contextAfter, h, Context.next, mixedAfter, hLoad]⟩
          · exact .inl fun ctx => by simp [contextAfter, h, Context.next, mixedAfter, hAdd, hLoad]
      · exact .inr ⟨b, fun ctx => h _⟩

/-- Without a halt, an analysis finds exactly the uses made at each step. -/
theorem analyse_iff (n : Nat) (s : MachineState) (ctx : Context) (item : Item)
    (hRuns : ∀ k < n, (step (stateAfter k s)).halted = false) :
    analyse n s ctx item = true ↔
      ∃ k < n, uses (stateAfter k s) (contextAfter k s ctx) item = true := by
  induction n generalizing s ctx with
  | zero => simp [analyse]
  | succ n ih =>
      have h0 : (step s).halted = false := hRuns 0 (by omega)
      have := ih (step s).state (ctx.next s) fun k hk => hRuns (k + 1) (by omega)
      simp only [analyse, h0, Bool.not_false, Bool.true_and, Bool.or_eq_true, this]
      constructor
      · rintro (h | ⟨k, hk, h⟩)
        · exact ⟨0, by omega, h⟩
        · exact ⟨k + 1, by omega, h⟩
      · rintro ⟨k, hk, h⟩
        cases k with
        | zero => exact .inl h
        | succ k => exact .inr ⟨k, by omega, h⟩

theorem runFuel_never_halts (n : Nat) (s : MachineState) (out : List Nibble)
    (hRuns : ∀ k, (step (stateAfter k s)).halted = false) :
    isHalted (runFuel n s out) = false := by
  induction n generalizing s out with
  | zero => rfl
  | succ n ih =>
      have h0 : (step s).halted = false := hRuns 0
      simp only [runFuel, h0, Bool.false_eq_true, ite_false]
      exact ih _ _ fun k => hRuns (k + 1)

/-- A run that repeats a state repeats it again after every further lap. -/
theorem stateAfter_periodic {s : MachineState} {start lap : Nat}
    (hRepeat : stateAfter (start + lap) s = stateAfter start s) (k : Nat) (hk : start ≤ k) :
    stateAfter (k + lap) s = stateAfter k s := by
  have h1 : k + lap = (start + lap) + (k - start) := by omega
  have h2 : k = start + (k - start) := by omega
  rw [h1, stateAfter_add, hRepeat, ← stateAfter_add, ← h2]

theorem never_halts {s : MachineState} {start lap : Nat} (hLap : 0 < lap)
    (hRepeat : stateAfter (start + lap) s = stateAfter start s)
    (hRuns : ∀ k < start + lap, (step (stateAfter k s)).halted = false) (k : Nat) :
    (step (stateAfter k s)).halted = false := by
  induction k using Nat.strongRecOn with
  | _ k ih =>
      by_cases hk : k < start + lap
      · exact hRuns k hk
      · have h : k = (k - lap) + lap := by omega
        rw [h, stateAfter_periodic hRepeat _ (by omega)]
        exact ih _ (by omega)

/-- Everything a looping program ever uses is found by the end of its second
lap. -/
theorem two_laps_suffice {s : MachineState} {start lap : Nat} (hLap : 0 < lap)
    (hRepeat : stateAfter (start + lap) s = stateAfter start s)
    (hRuns : ∀ k < start + lap, (step (stateAfter k s)).halted = false) (ctx : Context) (k : Nat) :
    Covers (analyse (start + 2 * lap) s ctx) (analyse k s ctx) := by
  have hNever := never_halts hLap hRepeat hRuns
  have hMixed : ∀ k, start + lap ≤ k →
      (contextAfter (k + lap) s ctx).mixed = (contextAfter k s ctx).mixed := by
    have hBase : (contextAfter (start + lap + lap) s ctx).mixed =
        (contextAfter (start + lap) s ctx).mixed := by
      rw [contextAfter_add (start + lap) lap, hRepeat]
      rcases lap_mixed lap (stateAfter start s) with h | ⟨b, h⟩
      · exact h _
      · rw [h, contextAfter_add start lap, h]
    intro k hk
    have h1 : k + lap = (start + lap + lap) + (k - (start + lap)) := by omega
    have h2 : k = (start + lap) + (k - (start + lap)) := by omega
    rw [h1, contextAfter_add, stateAfter_periodic hRepeat _ (by omega)]
    conv => rhs; rw [h2, contextAfter_add]
    rcases lap_mixed (k - (start + lap)) (stateAfter (start + lap) s) with h | ⟨b, h⟩
    · rw [h, h, hBase]
    · rw [h, h]
  have hUses : ∀ k item, uses (stateAfter k s) (contextAfter k s ctx) item = true →
      analyse (start + 2 * lap) s ctx item = true := by
    intro k
    induction k using Nat.strongRecOn with
    | _ k ih =>
        intro item h
        by_cases hk : k < start + 2 * lap
        · exact (analyse_iff _ _ _ _ fun k _ => hNever k).2 ⟨k, hk, h⟩
        · refine ih (k - lap) (by omega) item ?_
          have hk' : k = (k - lap) + lap := by omega
          have hOver : ∀ c, (contextAfter k s ctx).overwritten c = false →
              (contextAfter (k - lap) s ctx).overwritten c = false := by
            intro c hc
            cases h' : (contextAfter (k - lap) s ctx).overwritten c with
            | false => rfl
            | true =>
                rw [hk', contextAfter_add] at hc
                rw [contextAfter_overwritten _ _ _ _ h'] at hc
                exact hc
          have hState : stateAfter k s = stateAfter (k - lap) s := by
            conv => lhs; rw [hk']
            exact stateAfter_periodic hRepeat _ (by omega)
          have hMix : (contextAfter k s ctx).mixed = (contextAfter (k - lap) s ctx).mixed := by
            conv => lhs; rw [hk']
            exact hMixed _ (by omega)
          rw [hState] at h
          cases item <;>
            simp only [uses, Bool.and_eq_true, Bool.not_eq_true', hMix] at h ⊢ <;>
            first | exact h | exact ⟨h.1, hOver _ h.2⟩
  intro item h
  obtain ⟨k, _, h⟩ := (analyse_iff _ _ _ _ fun k _ => hNever k).1 h
  exact hUses k item h

/-- **Combining choices, for programs that loop.** If the original repeats a
state, and the analysis covers two laps after first reaching it, then no
combination of allowed values ever halts. -/
theorem looping_sound (program variant : Memory) (start lap n : Nat) (hLap : 0 < lap)
    (hRepeat : stateAfter (start + lap) (reset program) = stateAfter start (reset program))
    (hRuns : ∀ k < start + lap, (step (stateAfter k (reset program))).halted = false)
    (hEnough : start + 2 * lap ≤ n)
    (hAllowed : Allowed (programUse n program) program variant) (k : Nat) :
    isHalted (runFuel k (reset variant) []) = false := by
  rw [(run_related hAllowed k _ _ Context.start [] [] (reset_related _ program variant)
    ((analyse_mono hEnough _ _).trans (two_laps_suffice hLap hRepeat hRuns _ k)) rfl).1]
  exact runFuel_never_halts k _ _ (never_halts hLap hRepeat hRuns)

/-! ## Each idea on its own

`halting_sound` and `looping_sound` turn any of these into a statement about a
whole run, for one changed cell or for many. -/

/-- Changing one cell to an allowed value is an allowed variant. -/
theorem single_change (u : Use) (program : Memory) (cell : PC) (value : Nibble)
    (h : allowed u cell (program cell) value = true) :
    Allowed u program (writeMemory program cell value) := by
  intro c
  by_cases hc : c = cell
  · subst hc; simpa [writeMemory] using h
  · simpa [writeMemory, hc] using allowed_original u c (program c)

/-- **Never read.** A starting value that is not executed, printed or read as
data can be anything. -/
theorem unread_free (u : Use) (cell : PC) (original value : Nibble)
    (hFetched : u (.fetched cell) = false) (hPrinted : u (.printed cell) = false)
    (hData : readAsData u cell = false) : allowed u cell original value = true := by
  simp [allowed, hFetched, hPrinted, hData]

/-- **Overwritten first.** Once a cell has been overwritten, nothing that
happens later counts as a use of its starting value. -/
theorem overwritten_unused (fuel : Nat) (s : MachineState) (ctx : Context) (cell : PC)
    (h : ctx.overwritten cell = true) :
    analyse fuel s ctx (.fetched cell) = false ∧ analyse fuel s ctx (.printed cell) = false ∧
    readAsData (analyse fuel s ctx) cell = false := by
  suffices ∀ item ∈ [Item.fetched cell, .printed cell, .read cell, .loadedR0 cell, .loadedR1 cell],
      analyse fuel s ctx item = false by
    simp only [List.mem_cons, List.not_mem_nil, or_false, forall_eq_or_imp, forall_eq] at this
    simp [readAsData, this]
  induction fuel generalizing s ctx with
  | zero => intros; rfl
  | succ fuel ih =>
      intro item hItem
      have hNext := ih (step s).state (ctx.next s) (by simp [Context.next, h]) item hItem
      have hNow : uses s ctx item = false := by
        simp only [List.mem_cons, List.not_mem_nil, or_false] at hItem
        rcases hItem with rfl | rfl | rfl | rfl | rfl <;> simp [uses, h]
      simp [analyse, hNow, hNext]

/-- **Loaded but never used.** Loading a value into a register that is never
used does not count as reading it. -/
theorem unused_load_free (u : Use) (cell : PC) (original value : Nibble)
    (hFetched : u (.fetched cell) = false) (hPrinted : u (.printed cell) = false)
    (hRead : u (.read cell) = false)
    (h0 : u .r0 = false ∨ u (.loadedR0 cell) = false)
    (h1 : u .r1 = false ∨ u (.loadedR1 cell) = false) :
    allowed u cell original value = true := by
  apply unread_free u cell original value hFetched hPrinted
  rcases h0 with h0 | h0 <;> rcases h1 with h1 | h1 <;> simp [readAsData, hRead, h0, h1]

/-- **Output digits.** A value that is only printed can become any value with
the same number of digits. -/
theorem printed_choices (u : Use) (cell : PC) (original value : Nibble)
    (hPrinted : u (.printed cell) = true) (hFetched : u (.fetched cell) = false)
    (hData : readAsData u cell = false) :
    allowed u cell original value = true ↔
      decimalCharacterCount value = decimalCharacterCount original := by
  simp [allowed, hPrinted, hFetched, hData, decimalCharacterCount_eq_iff_sameOutputScoreClass,
    sameOutputScoreClass]

/-- **Swappable operations.** The opcodes that can replace each other, for each
combination of unused registers. -/
theorem swappable_opcodes (u : Use) :
    (List.range 16).filter (oneCell u) =
      (match u .r0, u .r1 with
        | false, false => [1, 2, 3, 4, 5, 6, 7]
        | false, true => [1, 2, 3, 5, 7]
        | true, false => [4, 6, 7]
        | true, true => [7]) ∧
    (List.range 16).filter (twoCell u) =
      (match u .r0, u .r1 with
        | false, false => [9, 10]
        | false, true => [9]
        | true, false => [10]
        | true, true => []) := by
  cases h0 : u .r0 <;> cases h1 : u .r1 <;> simp [List.range_succ, oneCell, twoCell, h0, h1]

/-- **R1 does not matter unless it is used.** If the analysis finds no use of
R1, a run can start with any R1. This is what makes it safe to track R1 through
ADD and SUB, and to forget it when LOAD replaces R0. -/
theorem unused_r1_irrelevant (n : Nat) (s : MachineState) (value : Nibble)
    (h : analyse n s Context.start .r1 = false) :
    isHalted (runFuel n { s with r1 := value } []) = isHalted (runFuel n s []) ∧
    charactersPrinted (runFuel n { s with r1 := value } []) = charactersPrinted (runFuel n s []) :=
  run_related (u := analyse n s Context.start) (program := s.memory) (variant := s.memory)
    (fun c => allowed_original _ c _) n _ _ Context.start [] []
    ⟨rfl, fun _ _ => ⟨rfl, rfl⟩, fun _ _ => rfl, fun h' => by simp [h] at h', fun _ _ => rfl⟩
    (fun _ h => h) rfl

/-- **R0 does not matter unless it is used.** -/
theorem unused_r0_irrelevant (n : Nat) (s : MachineState) (value : Nibble)
    (h : analyse n s Context.start .r0 = false) :
    isHalted (runFuel n { s with r0 := value } []) = isHalted (runFuel n s []) ∧
    charactersPrinted (runFuel n { s with r0 := value } []) = charactersPrinted (runFuel n s []) :=
  run_related (u := analyse n s Context.start) (program := s.memory) (variant := s.memory)
    (fun c => allowed_original _ c _) n _ _ Context.start [] []
    ⟨rfl, fun _ _ => ⟨rfl, rfl⟩, fun _ _ => rfl, fun _ => rfl, fun h' => by simp [h] at h'⟩
    (fun _ h => h) rfl

/-! ## Why the details matter -/

/-- Seven NOPs, then a loop: JNZ to a HALT, ADD, JMP back. -/
def lateMix : Memory := (initialState [7, 7, 7, 7, 7, 7, 7, 15, 12, 1, 13, 7, 0]).memory

set_option maxRecDepth 20000 in
/-- **One lap is not enough.** After ten steps this program is back in the state
it had after seven. An analysis stopping there would let the first NOP become
INC R1, but that variant halts. After the second lap it is refused. -/
theorem one_lap_is_not_enough :
    ((stateAfter 10 (reset lateMix)).pc = (stateAfter 7 (reset lateMix)).pc ∧
      (stateAfter 10 (reset lateMix)).r0 = (stateAfter 7 (reset lateMix)).r0 ∧
      (stateAfter 10 (reset lateMix)).r1 = (stateAfter 7 (reset lateMix)).r1 ∧
      ∀ c, (stateAfter 10 (reset lateMix)).memory c = (stateAfter 7 (reset lateMix)).memory c) ∧
    allowed (programUse 10 lateMix) 0 (lateMix 0) 4 = true ∧
    isHalted (runFuel 20 (reset (writeMemory lateMix 0 4)) []) = true ∧
    allowed (programUse 13 lateMix) 0 (lateMix 0) 4 = false := by
  decide

set_option maxRecDepth 20000 in
/-- **A printed value that is also used must stay fixed.** In `9 3 8 0 F`, cell
3 is printed but also loaded into R0, which decides a jump. The old Haskell
generalizer allowed any digit there, but with 5 the program is still running
after 100 steps. -/
theorem printed_and_used_is_fixed :
    isHalted (runFuel 4 (reset (initialState [9, 3, 8, 0, 15]).memory) []) = true ∧
    allowed (programUse 4 (initialState [9, 3, 8, 0, 15]).memory) 3 0 5 = false ∧
    isHalted (runFuel 100 (reset (initialState [9, 3, 8, 5, 15]).memory) []) = false := by
  decide

end Formalisation.CellChoices
