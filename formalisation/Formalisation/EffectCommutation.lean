import Formalisation.Machine

/-!
# Commutation from read/write independence

This file states a reusable sufficient condition for two decoded instruction
effects to commute. An effect declares the state locations it reads and writes;
its result on written locations and its emitted output must depend only on the
declared reads, and it must preserve every location outside its write set.

This is a theorem about already-decoded effects. It does not establish that
reordering encoded instruction bytes preserves control flow or operand meaning.
-/
namespace Formalisation.EffectCommutation

abbrev Store (Key Value : Type) := Key → Value

/-- A deterministic instruction effect with semantic read/write footprints. -/
structure LocalEffect (Key Value Output : Type) where
  reads : Key → Prop
  writes : Key → Prop
  run : Store Key Value → Store Key Value
  emit : Store Key Value → List Output
  /-- Values written by the effect depend only on its declared reads. -/
  run_stable_on_writes : ∀ s t,
    (∀ key, reads key → s key = t key) →
    ∀ key, writes key → run s key = run t key
  /-- Emitted output depends only on the effect's declared reads. -/
  emit_stable_on_reads : ∀ s t,
    (∀ key, reads key → s key = t key) → emit s = emit t
  /-- Locations outside the write footprint are unchanged. -/
  preserves_outside_writes : ∀ s key, ¬ writes key → run s key = s key

/-- Sequentially run two decoded effects and concatenate their output traces. -/
def sequence {Key Value Output : Type}
    (first second : LocalEffect Key Value Output) :
    Store Key Value → Store Key Value × List Output := fun state =>
  (second.run (first.run state),
    first.emit state ++ second.emit (first.run state))

/-- A fixed literal output is an identity state effect with an empty read/write
footprint. -/
def literalOutput {Key Value Output : Type} (value : Output) :
    LocalEffect Key Value Output where
  reads := fun _ => False
  writes := fun _ => False
  run := id
  emit := fun _ => [value]
  run_stable_on_writes := by simp
  emit_stable_on_reads := by intros; rfl
  preserves_outside_writes := by intros; rfl

/-- Two effects commute if neither writes something read by the other, their
write footprints are disjoint, and their output traces commute. The result is
equality of both the complete final store and the exact output sequence. -/
theorem independent_effects_commute
    {Key Value Output : Type}
    (first second : LocalEffect Key Value Output)
    (firstWritesAvoidSecondReads :
      ∀ key, first.writes key → ¬ second.reads key)
    (secondWritesAvoidFirstReads :
      ∀ key, second.writes key → ¬ first.reads key)
    (writesDisjoint :
      ∀ key, first.writes key → ¬ second.writes key)
    (outputsCommute :
      ∀ state,
        first.emit state ++ second.emit state =
          second.emit state ++ first.emit state)
    (state : Store Key Value) :
    sequence first second state = sequence second first state := by
  have finalStoresEqual :
      second.run (first.run state) = first.run (second.run state) := by
    funext key
    by_cases hFirst : first.writes key
    · have hSecond : ¬ second.writes key := writesDisjoint key hFirst
      have hReads : ∀ readKey, first.reads readKey →
          second.run state readKey = state readKey := by
        intro readKey hRead
        apply second.preserves_outside_writes state readKey
        intro hWrite
        exact (secondWritesAvoidFirstReads readKey hWrite) hRead
      rw [second.preserves_outside_writes (first.run state) key hSecond,
        first.run_stable_on_writes (second.run state) state
          (fun readKey hRead => hReads readKey hRead) key hFirst]
    · by_cases hSecond : second.writes key
      · have hReads : ∀ readKey, second.reads readKey →
            first.run state readKey = state readKey := by
          intro readKey hRead
          apply first.preserves_outside_writes state readKey
          intro hWrite
          exact (firstWritesAvoidSecondReads readKey hWrite) hRead
        rw [second.run_stable_on_writes (first.run state) state
            (fun readKey hRead => hReads readKey hRead) key hSecond,
          first.preserves_outside_writes (second.run state) key hFirst]
      · rw [second.preserves_outside_writes (first.run state) key hSecond,
          first.preserves_outside_writes state key hFirst,
          first.preserves_outside_writes (second.run state) key hFirst,
          second.preserves_outside_writes state key hSecond]
  have firstOutputStableAfterSecond :
      first.emit (second.run state) = first.emit state := by
    apply first.emit_stable_on_reads
    intro key hRead
    apply second.preserves_outside_writes state key
    intro hWrite
    exact (secondWritesAvoidFirstReads key hWrite) hRead
  have secondOutputStableAfterFirst :
      second.emit (first.run state) = second.emit state := by
    apply second.emit_stable_on_reads
    intro key hRead
    apply first.preserves_outside_writes state key
    intro hWrite
    exact (firstWritesAvoidSecondReads key hWrite) hRead
  unfold sequence
  apply Prod.ext
  · exact finalStoresEqual
  · rw [secondOutputStableAfterFirst, firstOutputStableAfterSecond]
    exact outputsCommute state

/-- A silent effect commutes observably with another silent effect whenever
their state effects satisfy the read/write independence conditions. -/
theorem silent_effects_commute
    {Key Value Output : Type}
    (first second : LocalEffect Key Value Output)
    (firstSilent : ∀ state, first.emit state = [])
    (secondSilent : ∀ state, second.emit state = [])
    (firstWritesAvoidSecondReads :
      ∀ key, first.writes key → ¬ second.reads key)
    (secondWritesAvoidFirstReads :
      ∀ key, second.writes key → ¬ first.reads key)
    (writesDisjoint :
      ∀ key, first.writes key → ¬ second.writes key)
    (state : Store Key Value) :
    sequence first second state = sequence second first state := by
  apply independent_effects_commute first second
    firstWritesAvoidSecondReads secondWritesAvoidFirstReads writesDisjoint
  · intro state'
    simp [firstSilent, secondSilent]

/-- A fixed literal output commutes with any silent, footprint-verified effect.
The silent effect may update registers or memory, but it cannot change the
literal already decoded for the output instruction. -/
theorem literal_output_commutes_with_silent_effect
    {Key Value Output : Type}
    (value : Output) (silent : LocalEffect Key Value Output)
    (silentEffectEmitsNothing : ∀ state, silent.emit state = [])
    (state : Store Key Value) :
    sequence (literalOutput value) silent state =
      sequence silent (literalOutput value) state := by
  apply independent_effects_commute
  · intro key hWrite
    exact False.elim hWrite
  · intro key hWrite hRead
    exact hRead
  · intro key hWrite
    intro hSilentWrite
    exact False.elim hWrite
  · intro state'
    simp [literalOutput, silentEffectEmitsNothing]

private def r0Slot : Fin 2 := ⟨0, by decide⟩
private def r1Slot : Fin 2 := ⟨1, by decide⟩

/-- A small concrete instance: increment one register slot in a two-slot store. -/
private def registerIncrementEffect (slot : Fin 2) :
    LocalEffect (Fin 2) Nibble Nibble where
  reads := fun key => key = slot
  writes := fun key => key = slot
  run := fun state key =>
    if key = slot then Fin.ofNat 16 (Fin.val (state slot) + 1) else state key
  emit := fun _ => []
  run_stable_on_writes := by
    intro state other hReads key hWrite
    subst key
    have hValue := hReads slot rfl
    simp [hValue]
  emit_stable_on_reads := by
    intro state other hReads
    rfl
  preserves_outside_writes := by
    intro state key hOutside
    simp [hOutside]

/-- The generic footprint theorem recovers the familiar fact that incrementing
R0 and incrementing R1 commute, including their exact output behavior. -/
theorem independent_register_increments_commute
    (state : Store (Fin 2) Nibble) :
    sequence (registerIncrementEffect r0Slot)
        (registerIncrementEffect r1Slot) state =
      sequence (registerIncrementEffect r1Slot)
        (registerIncrementEffect r0Slot) state := by
  apply independent_effects_commute
  · intro key hWrite hRead
    have h01 : r0Slot ≠ r1Slot := by decide
    exact h01 (hWrite.symm.trans hRead)
  · intro key hWrite hRead
    have h10 : r1Slot ≠ r0Slot := by decide
    exact h10 (hWrite.symm.trans hRead)
  · intro key hWrite hOtherWrite
    have h01 : r0Slot ≠ r1Slot := by decide
    exact h01 (hWrite.symm.trans hOtherWrite)
  · intro
    simp [registerIncrementEffect]

end Formalisation.EffectCommutation
