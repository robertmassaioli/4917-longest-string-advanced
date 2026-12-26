import Formalisation.CellChoices

/-!
# Soundness of the tree search

`c-impl/src/tree_search.hpp` searches many programs at once. This module proves
the ideas it relies on:

1. **Undecided cells.** A program that has read only decided cells runs exactly
   as every other program that agrees on them (`undecided_cells_irrelevant`).
2. **Never halts.** If no reachable instruction halts or stores to a cell that
   decides where the program goes, it runs forever, whatever the other cells
   hold (`region_never_halts`).
3. **Repeats.** Reaching the same known cells, registers and address twice means
   the program loops, for every choice of the undecided cells
   (`partial_repeat_never_halts`).
4. **Blocks.** A run of register instructions has the effect of one update of the
   form `r0' = a*r0 + b*r1 + c`, `r1' = d*r1 + e` (`Block` theorems).

It also proves the idea behind loop detection in the GPU searches: every loop jumps
back or wraps (`every_lap_has_a_landmark`).
-/

namespace Formalisation.TreeSearch

open CellChoices

theorem nibble_cases (x : Nibble) :
    x.val = 0 ∨ x.val = 1 ∨ x.val = 2 ∨ x.val = 3 ∨ x.val = 4 ∨ x.val = 5 ∨ x.val = 6 ∨
    x.val = 7 ∨ x.val = 8 ∨ x.val = 9 ∨ x.val = 10 ∨ x.val = 11 ∨ x.val = 12 ∨ x.val = 13 ∨
    x.val = 14 ∨ x.val = 15 := by
  have := x.isLt
  omega

/-! ## Undecided cells -/

/-- The cells whose current value the next instruction uses. -/
def reads (s : MachineState) (c : PC) : Prop :=
  c = s.pc ∨
  (8 ≤ (s.memory s.pc).val ∧ c = pcAdd s.pc 1) ∨
  (((s.memory s.pc).val = 9 ∨ (s.memory s.pc).val = 10) ∧ c = s.memory (pcAdd s.pc 1))

/-- The known cells after the next instruction: a store makes its target known. -/
def knownAfter (known : PC → Prop) (s : MachineState) (c : PC) : Prop :=
  known c ∨
  (((s.memory s.pc).val = 11 ∨ (s.memory s.pc).val = 12) ∧ c = s.memory (pcAdd s.pc 1))

/-- Two machines that match on every known cell. -/
structure Agree (known : PC → Prop) (s t : MachineState) : Prop where
  pc : t.pc = s.pc
  r0 : t.r0 = s.r0
  r1 : t.r1 = s.r1
  memory : ∀ c, known c → t.memory c = s.memory c

/-- One instruction that reads only known cells does the same thing in both. -/
theorem agree_step {known : PC → Prop} {s t : MachineState} (h : Agree known s t)
    (hReads : ∀ c, reads s c → known c) :
    (step t).halted = (step s).halted ∧ (step t).output = (step s).output ∧
    Agree (knownAfter known s) (step s).state (step t).state := by
  have hOp : t.memory t.pc = s.memory s.pc := by
    rw [h.pc]; exact h.memory _ (hReads _ (.inl rfl))
  have hOperand : 8 ≤ (s.memory s.pc).val →
      t.memory (pcAdd t.pc 1) = s.memory (pcAdd s.pc 1) := fun hWide => by
    rw [h.pc]; exact h.memory _ (hReads _ (.inr (.inl ⟨hWide, rfl⟩)))
  have hTarget : (s.memory s.pc).val = 9 ∨ (s.memory s.pc).val = 10 →
      t.memory (s.memory (pcAdd s.pc 1)) = s.memory (s.memory (pcAdd s.pc 1)) := fun hLoad =>
    h.memory _ (hReads _ (.inr (.inr ⟨hLoad, rfl⟩)))
  have hKeep : ∀ c, known c → t.memory c = s.memory c := h.memory
  rcases nibble_cases (s.memory s.pc) with
    e | e | e | e | e | e | e | e | e | e | e | e | e | e | e | e <;>
  · have e' : (t.memory t.pc).val = _ := (congrArg Fin.val hOp).trans e
    simp only [e] at hOperand hTarget
    refine ⟨?_, ?_, ⟨?_, ?_, ?_, ?_⟩⟩ <;>
      simp_all [step, h.pc, h.r0, h.r1, knownAfter, writeMemory] <;>
      (intro c hc; split <;> simp_all)

/-- The instructions of the first `n` steps read only cells known by then. -/
def ReadsKnown : Nat → (PC → Prop) → MachineState → Prop
  | 0, _, _ => True
  | n + 1, known, s =>
      (∀ c, reads s c → known c) ∧
      ((step s).halted = false → ReadsKnown n (knownAfter known s) (step s).state)

/-- **Undecided cells.** If a run reads a cell only once it is known, every machine that
agrees on the known cells halts at the same step, or not at all, with the same output. -/
theorem undecided_cells_irrelevant (n : Nat) {known : PC → Prop} {s t : MachineState}
    (out : List Nibble) (h : Agree known s t) (hRun : ReadsKnown n known s) :
    isHalted (runFuel n t out) = isHalted (runFuel n s out) ∧
    charactersPrinted (runFuel n t out) = charactersPrinted (runFuel n s out) := by
  induction n generalizing known s t out with
  | zero => simp [runFuel, isHalted, charactersPrinted]
  | succ n ih =>
      obtain ⟨hHalted, hOutput, hNext⟩ := agree_step h hRun.1
      cases hs : (step s).halted with
      | true => simp [runFuel, hHalted, hOutput, hs, isHalted, charactersPrinted]
      | false =>
          simp only [runFuel, hHalted, hOutput, hs, Bool.false_eq_true, ite_false]
          exact ih _ hNext (hRun.2 hs)

/-! ## Never halts -/

/-- A set of addresses that execution cannot leave. `fixed` marks the cells that decide
where the program goes, and `code` gives their values. Nothing is said about the others. -/
structure Region (inside fixed : PC → Prop) (code : Memory) : Prop where
  opcode : ∀ p, inside p → fixed p ∧ (code p).val ≠ 0
  oneCell : ∀ p, inside p → (code p).val < 8 → inside (pcAdd p 1)
  twoCell : ∀ p, inside p → 8 ≤ (code p).val → (code p).val ≠ 13 → inside (pcAdd p 2)
  operand : ∀ p, inside p → 11 ≤ (code p).val → fixed (pcAdd p 1)
  store : ∀ p, inside p → (code p).val = 11 ∨ (code p).val = 12 → ¬ fixed (code (pcAdd p 1))
  jump : ∀ p, inside p → 13 ≤ (code p).val → inside (code (pcAdd p 1))

theorem region_step {inside fixed : PC → Prop} {code : Memory} (h : Region inside fixed code)
    {s : MachineState} (hPc : inside s.pc) (hCode : ∀ c, fixed c → s.memory c = code c) :
    (step s).halted = false ∧ inside (step s).state.pc ∧
    ∀ c, fixed c → (step s).state.memory c = code c := by
  have hOp : s.memory s.pc = code s.pc := hCode _ (h.opcode _ hPc).1
  have hNonzero := (h.opcode _ hPc).2
  have hOne := h.oneCell _ hPc
  have hTwo := h.twoCell _ hPc
  have hStore := h.store _ hPc
  have hJump := h.jump _ hPc
  have hOperand : 11 ≤ (code s.pc).val → s.memory (pcAdd s.pc 1) = code (pcAdd s.pc 1) :=
    fun hWide => hCode _ (h.operand _ hPc hWide)
  rcases nibble_cases (code s.pc) with
    e | e | e | e | e | e | e | e | e | e | e | e | e | e | e | e
  · exact absurd e hNonzero
  all_goals
    have e' : (s.memory s.pc).val = _ := (congrArg Fin.val hOp).trans e
    rw [e] at hOne hTwo hStore hJump hOperand
    simp only [step, e']
  iterate 7 exact ⟨trivial, hOne (by omega), hCode⟩
  iterate 3 exact ⟨trivial, hTwo (by omega) (by omega), hCode⟩
  iterate 2
    refine ⟨trivial, hTwo (by omega) (by omega), fun c hc => ?_⟩
    rw [hOperand (by omega)]
    have hne : c ≠ code (pcAdd s.pc 1) := fun heq => hStore (by omega) (heq ▸ hc)
    rw [writeMemory_preserves_unequal _ _ _ _ hne]
    exact hCode c hc
  · exact ⟨trivial, by rw [hOperand (by omega)]; exact hJump (by omega), hCode⟩
  all_goals
    refine ⟨trivial, ?_, hCode⟩
    rw [hOperand (by omega)]
    split
    · first | exact hJump (by omega) | exact hTwo (by omega) (by omega)
    · first | exact hTwo (by omega) (by omega) | exact hJump (by omega)

/-- **Never halts.** Any machine inside a region runs forever, whatever its registers
and its other cells hold. -/
theorem region_never_halts {inside fixed : PC → Prop} {code : Memory}
    (h : Region inside fixed code) (n : Nat) {s : MachineState} (out : List Nibble)
    (hPc : inside s.pc) (hCode : ∀ c, fixed c → s.memory c = code c) :
    isHalted (runFuel n s out) = false := by
  induction n generalizing s out with
  | zero => rfl
  | succ n ih =>
      obtain ⟨hHalted, hNext, hKeep⟩ := region_step h hPc hCode
      simp only [runFuel, hHalted, Bool.false_eq_true, ite_false]
      exact ih _ hNext hKeep

/-! ## Repeats -/

/-- Cells that are not known still hold their starting values. -/
def Untouched (known : PC → Prop) (program : Memory) (s : MachineState) : Prop :=
  ∀ c, ¬ known c → s.memory c = program c

theorem untouched_step {known : PC → Prop} {program : Memory} {s : MachineState}
    (h : Untouched known program s) :
    Untouched (knownAfter known s) program (step s).state := by
  intro c hc
  have hOld : ¬ known c := fun hk => hc (.inl hk)
  have hKeep := h c hOld
  have hTarget : (s.memory s.pc).val = 11 ∨ (s.memory s.pc).val = 12 →
      c ≠ s.memory (pcAdd s.pc 1) := fun hop heq => hc (.inr ⟨hop, heq⟩)
  rcases nibble_cases (s.memory s.pc) with
    e | e | e | e | e | e | e | e | e | e | e | e | e | e | e | e <;>
  rw [e] at hTarget <;> simp only [step, e]
  all_goals first
    | exact hKeep
    | (rw [writeMemory_preserves_unequal _ _ _ _ (hTarget (by omega))]; exact hKeep)

/-- Machines with the same known cells, registers and address are the same machine,
because the remaining cells still hold what the program started with. -/
theorem same_known_same_state {known : PC → Prop} {program : Memory} {s t : MachineState}
    (hs : Untouched known program s) (ht : Untouched known program t)
    (h : Agree known s t) : t = s := by
  have hMemory : t.memory = s.memory := by
    funext c
    by_cases hc : known c
    · exact h.memory c hc
    · rw [ht c hc, hs c hc]
  cases s; cases t
  simp only [MachineState.mk.injEq]
  exact ⟨hMemory, h.r0, h.r1, h.pc⟩

/-- **Repeats.** Coming back to the same known cells, registers and address without
halting means the program never halts. -/
theorem partial_repeat_never_halts {known : PC → Prop} {program : Memory} {s : MachineState}
    {start lap : Nat} (hLap : 0 < lap)
    (hFirst : Untouched known program (stateAfter start s))
    (hSecond : Untouched known program (stateAfter (start + lap) s))
    (h : Agree known (stateAfter start s) (stateAfter (start + lap) s))
    (hRuns : ∀ k < start + lap, (step (stateAfter k s)).halted = false)
    (n : Nat) (out : List Nibble) :
    isHalted (runFuel n s out) = false :=
  runFuel_never_halts n s out
    (never_halts hLap (same_known_same_state hFirst hSecond h) hRuns)

/-! ## Blocks -/

/-- The effect of a block on the registers, with coefficients taken mod 16. -/
structure Block where
  (a b c d e : Nat)

def Block.r0 (k : Block) (r0 r1 : Nibble) : Nibble :=
  Fin.ofNat 16 (k.a * r0.val + k.b * r1.val + k.c)

def Block.r1 (k : Block) (r1 : Nibble) : Nibble := Fin.ofNat 16 (k.d * r1.val + k.e)

/-- `k` describes how the registers got from `r0`, `r1` to those of `s`. -/
def Block.Describes (k : Block) (r0 r1 : Nibble) (s : MachineState) : Prop :=
  s.r0 = k.r0 r0 r1 ∧ s.r1 = k.r1 r1

/-- A block starts out changing nothing. -/
theorem Block.start (s : MachineState) : Block.Describes ⟨1, 0, 0, 1, 0⟩ s.r0 s.r1 s := by
  constructor <;> apply Fin.ext <;> simp [Block.r0, Block.r1, Fin.ofNat] <;> omega

/-- The block after one more register, print, load or unconditional jump. Subtracting
one is adding 15, and subtracting `x` is adding `15 * x`. -/
def Block.extend (k : Block) (s : MachineState) : Block :=
  match (s.memory s.pc).val with
  | 1 => { k with b := k.b + k.d, c := k.c + k.e }
  | 2 => { k with b := k.b + 15 * k.d, c := k.c + 15 * k.e }
  | 3 => { k with c := k.c + 1 }
  | 4 => { k with e := k.e + 1 }
  | 5 => { k with c := k.c + 15 }
  | 6 => { k with e := k.e + 15 }
  | 9 => { k with a := 0, b := 0, c := (s.memory (s.memory (pcAdd s.pc 1))).val }
  | 10 => { k with d := 0, e := (s.memory (s.memory (pcAdd s.pc 1))).val }
  | _ => k

/-- **Blocks.** Extending a block keeps it an exact description of the registers. This
covers every instruction, as stores and conditional jumps leave both registers alone. -/
theorem Block.extend_describes {k : Block} {r0 r1 : Nibble} {s : MachineState}
    (h : k.Describes r0 r1 s) : (k.extend s).Describes r0 r1 (step s).state := by
  obtain ⟨h0, h1⟩ := h
  have v0 : s.r0.val = (k.a * r0.val + k.b * r1.val + k.c) % 16 := by rw [h0]; rfl
  have v1 : s.r1.val = (k.d * r1.val + k.e) % 16 := by rw [h1]; rfl
  rcases nibble_cases (s.memory s.pc) with
    e | e | e | e | e | e | e | e | e | e | e | e | e | e | e | e <;>
  simp only [step, Block.extend, e, Block.Describes] <;>
  refine ⟨?_, ?_⟩ <;>
  first
    | exact h0
    | exact h1
    | (apply Fin.ext
       simp only [Block.r0, Block.r1, Fin.ofNat, Nat.add_mul, Nat.mul_assoc, Nat.zero_mul]
       have := s.r1.isLt
       omega)

/-! ## Loop landmarks

The GPU searches look for a repeat only after a step that did not increase the address:
a jump back, or a wrap past cell 15. -/

/-- If no step of a lap lowered or kept the address, the address only grew. -/
theorem pc_grows {s : MachineState} (n : Nat)
    (h : ∀ k < n, (stateAfter k s).pc.val < (stateAfter (k + 1) s).pc.val) :
    s.pc.val + n ≤ (stateAfter n s).pc.val := by
  induction n with
  | zero => simp [stateAfter]
  | succ n ih =>
      have h1 := ih fun k hk => h k (by omega)
      have h2 := h n (by omega)
      omega

/-- **Landmarks.** Every lap of a loop has a step that jumps back, stays put or wraps,
so checking only after those steps still meets every loop. A match compares the whole
state, so `never_halts` shows that it is a real loop. -/
theorem every_lap_has_a_landmark {s : MachineState} {lap : Nat} (hLap : 0 < lap)
    (hRepeat : stateAfter lap s = s) :
    ∃ k < lap, (stateAfter (k + 1) s).pc.val ≤ (stateAfter k s).pc.val := by
  apply Classical.byContradiction
  intro hNone
  have h := pc_grows (s := s) lap fun k hk =>
    Nat.lt_of_not_le fun hle => hNone ⟨k, hk, hle⟩
  rw [hRepeat] at h
  omega

end Formalisation.TreeSearch
