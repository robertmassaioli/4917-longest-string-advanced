/-!
# A checked modular loop summary

This is a proof-only result for the reset-state, single-counter loop shape:
one body execution changes R0 by exactly +1 or -1 modulo 16, the loop test
is `JNZ R0`, and each body emits the same fixed output. It deliberately does
not recognize arbitrary instruction streams.
-/

namespace Formalisation

/-- The R0 value after one upward modular-counter update. -/
def modularUp (r : Nat) : Nat := (r + 1) % 16

/-- The R0 value after one downward modular-counter update. -/
def modularDown (r : Nat) : Nat := (r + 15) % 16

/-- R0 after `n` repetitions of the summarized body. -/
def repeatUpdate (update : Nat → Nat) : Nat → Nat → Nat
  | 0, r => r
  | n + 1, r => repeatUpdate update n (update r)

theorem modularUp_returns_to_zero_after_16 :
    repeatUpdate modularUp 16 0 = 0 := by decide

theorem modularDown_returns_to_zero_after_16 :
    repeatUpdate modularDown 16 0 = 0 := by decide

/-- Starting from reset R0=0, neither unit-step counter reaches zero at an
intermediate positive iteration. This makes the first JNZ zero-hit exact. -/
theorem modularUp_no_earlier_zero :
    ∀ k : Fin 16, k.val ≠ 0 → repeatUpdate modularUp k.val 0 ≠ 0 := by decide

theorem modularDown_no_earlier_zero :
    ∀ k : Fin 16, k.val ≠ 0 → repeatUpdate modularDown k.val 0 ≠ 0 := by decide

/-- Character score after repeatedly executing a body with fixed output width. -/
def fixedBodyScore : Nat → Nat → Nat
  | 0, _ => 0
  | n + 1, charsPerBody => charsPerBody + fixedBodyScore n charsPerBody

/-- Once the structural proof establishes the number of loop bodies, exact
score accounting is multiplication by the fixed per-body output width. -/
theorem fixedBody_score (iterations charsPerBody : Nat) :
    fixedBodyScore iterations charsPerBody = iterations * charsPerBody := by
  induction iterations with
  | zero => simp [fixedBodyScore]
  | succ n ih => simp [fixedBodyScore, ih, Nat.succ_mul, Nat.add_comm]

end Formalisation
