set_option maxRecDepth 10000
set_option maxHeartbeats 1000000

namespace Formalisation.LaneSchedule

/-- The 16 by 16 tiled form of the GPU lane transpose. -/
def laneToSlot (lane : Fin 256) : Fin 256 :=
  ⟨(lane.val % 16) * 16 + lane.val / 16, by omega⟩

/-- Transposing the square tile again recovers the original lane. -/
def slotToLane (slot : Fin 256) : Fin 256 :=
  ⟨(slot.val % 16) * 16 + slot.val / 16, by omega⟩

theorem slotToLane_laneToSlot (lane : Fin 256) :
    slotToLane (laneToSlot lane) = lane := by decide +revert

theorem laneToSlot_slotToLane (slot : Fin 256) :
    laneToSlot (slotToLane slot) = slot := by decide +revert

theorem laneToSlot_injective : ∀ a b, laneToSlot a = laneToSlot b → a = b := by
  intro a b h
  have := congrArg slotToLane h
  simpa only [slotToLane_laneToSlot] using this

theorem laneToSlot_surjective : ∀ slot, ∃ lane, laneToSlot lane = slot := by
  intro slot
  exact ⟨slotToLane slot, laneToSlot_slotToLane slot⟩

end Formalisation.LaneSchedule
