import Formalisation.Machine

/-!
# Candidate ID nibble permutation

Candidate IDs store their most significant nibble at the left of the program,
while the packed machine word stores cell zero in its least significant nibble.
The implementation reverses all sixteen nibble lanes with SWAR masks and
shifts, then removes the zero lanes introduced by a short candidate.
-/

namespace Formalisation

/-- The sixteen source lanes, low lane first, for a length-`n` candidate.
The ID is represented by its big-endian nibble list, padded to sixteen lanes
on the high side before the fixed lane reversal. -/
def candidateSourceLanes (program : List Nibble) : List Nibble :=
  (program.reverse) ++ List.replicate (16 - program.length) 0

/-- The nibble-lane effect of the fixed 64-bit SWAR reversal. -/
def candidateSwarLanes (program : List Nibble) : List Nibble :=
  ((candidateSourceLanes program).reverse).drop (16 - program.length)

/-- Reversing sixteen nibble lanes and discarding the high padding lanes is
exactly the existing initial-memory encoding, for every candidate length from
one through sixteen (and also for the empty list used in the induction). -/
theorem candidate_swar_lanes_eq_initial_encoding (program : List Nibble)
    (_hLength : program.length ≤ 16) :
    candidateSwarLanes program = program := by
  simp [candidateSwarLanes, candidateSourceLanes, List.reverse_append,
    List.reverse_replicate]

/-- The lane-level result agrees cell by cell with the machine's zero-padded
initial memory. -/
theorem candidate_swar_lane_eq_initial_memory (program : List Nibble)
    (hLength : program.length ≤ 16) (cell : PC) :
    (candidateSwarLanes program).getD cell.val 0 =
      (initialState program).memory cell := by
  rw [candidate_swar_lanes_eq_initial_encoding program hLength]
  simp [initialState]

end Formalisation
