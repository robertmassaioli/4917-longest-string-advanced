# Round 3 candidate 7: modular single-counter loop

## Result

This candidate has a Lean-checked, proof-only result in
`Formalisation/ModularLoop.lean`. For a reset counter `R0 = 0`, if each
completed body changes only the summarized counter by exactly `+1` or `-1`
modulo 16, then the first post-body `JNZ R0` zero hit occurs after exactly 16
bodies. The proof establishes that the counter is nonzero at every positive
intermediate iteration from 1 through 15 and is zero at iteration 16. A body
that emits a fixed number `w` of characters therefore scores exactly `16*w`.

## Scope and decision

No search optimization is integrated. The theorem concerns an abstract body
summary; it does not recognize a concrete bytecode loop, prove that all
control-flow paths implement that summary, account for path-dependent output,
or establish that the body is reached only from its loop header. A sound
recognizer would need to check a unique entry/header, immutable code and data,
one branch-free body path, no LOAD/STORE, exactly one final R0 unit update,
an R0-zero loop exit, and fixed output width. It would also need to preserve
the simulator's exact step count and candidate accounting.

This result is intentionally narrower than solving general
`r0 + k*d = 0 (mod 16)`: it covers only reset `r0=0` and `d ∈ {1,15}`. It
does not claim a bound for any program that fails the listed structural
conditions. The round's requested recognizer and search integration are
therefore rejected; the checked theorem records a possible summary lemma for
a future recognizer.
