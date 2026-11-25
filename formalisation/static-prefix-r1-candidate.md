# Candidate A: static sequential prefix ending in HALT

## Exact rule

For an exact length-`N` reset vector, classify it when there is an integer
`n` with `1 ≤ n < min(N, 16)` such that cells `0 .. n-1` contain opcodes
1–7 and cell `n` contains opcode 0.  The reset memory model is a 16-cell
vector; a missing source-list entry is zero padded.  Thus the terminal cell
is observable whenever `n < 16`, including for short source lists.  The
nonempty condition leaves the already implemented cell-zero HALT rule to its
existing guard.

The Lean predicate `Formalisation.StaticPrefixR1.MatchesR1` records the
nonempty prefix, the 16-cell bound, the seven allowed opcode values, and the
terminal zero using the same `List.getD` padding as `initialState`.
`matchesR1_halts_silently` proves a halted result with empty output at fuel
`n + 1`. Its underlying `runFuel_registerPrefix_then_halt` theorem works for
any initial registers and any starting PC, and uses the machine's actual
wrapped `pcAdd`. The bound `n < 16` makes this a straight, nonwrapping prefix
from reset PC 0, so prefix bytes are fetched exactly once in order. Opcodes
1–7 update only registers, preserve memory, emit nothing, do not halt, and
advance one cell; the final opcode 0 halts without output.

## Exact coverage

For a fixed vector length `N`, successful nonempty first prefixes are
disjoint. For each possible terminal location `n = 1 .. N-1`, the number of
vectors is `7^n · 16^(N-n-1)`: choose each of the first `n` opcodes from
1–7, fix the next cell to zero, and leave all later cells arbitrary. Therefore

```text
covered(N) = Σ[n=1..N-1] 7^n · 16^(N-n-1)
           = (16^N - 7^N)/9 - 16^(N-1)
fraction(N) = covered(N) / 16^N
```

| N | Covered vectors | Total vectors | Coverage |
|---:|---:|---:|---:|
| 7 | 12,957,441 | 268,435,456 | 4.827022925% |
| 9 | 3,336,046,385 | 68,719,476,736 | 4.854586419% |
| 16 | 896,713,033,257,484,359 | 18,446,744,073,709,551,616 | 4.861091094% |

If counting the empty prefix as well, the formula is
`Σ[n=0..N-1] 7^n · 16^(N-n-1) = (16^N - 7^N)/9`; that extra class is exactly
the existing first-cell-zero rule.

## Check cost and prefix subtrees

The predicate reads cells in order and stops at the first value outside
1–7, or at the first zero after at least one register opcode. It needs at most
`min(N, 16)` nibble reads (at most 16), with no register or machine simulation.
For each matching sequence of `n` register opcodes and its following zero,
all `16^(N-n-1)` suffixes share the same verdict. In a lexicographic
prefix-ID trie these vectors are one contiguous ID subtree rooted at that
prefix. The `7^n` roots at each depth `n` are pairwise disjoint; their subtree
sizes yield the coverage sum above. An enumerator that visits IDs in prefix
order can skip each entire suffix subtree after checking its root prefix.

## Verification record

The module has no `sorry` or `admit`. The candidate was checked with
`lake build Formalisation.StaticPrefixR1`, full `lake build`, and
`git diff --check` on branch `codex/static-rule-prefix`.
