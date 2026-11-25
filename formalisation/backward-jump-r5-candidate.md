# Candidate R5: one-byte prefix to an earlier unconditional jump target

## Predicate and theorem

For a reset program, choose `p` with `1 ≤ p ≤ 14`. Require cells `0 .. p-1`
to contain only opcodes 1–7, cell `p` to contain opcode 13, and the operand at
cell `p+1` to be an address `q < p`. This is deliberately narrower than the
general R5 proposal: the traversed prefix contains only one-byte register
instructions, so every address from 0 through `p` is an instruction boundary.
The `p ≤ 14` bound keeps the jump operand fetch within the nonwrapped portion
of the 16-cell memory.

`Formalisation.BackwardJumpR5.MatchesR5` is this static predicate.
`matchesR5_neverHalts` proves that for every fuel, execution returns
`outOfFuel` with an empty output list. Its invariant covers reset PC 0 through
PC `p`, fixes memory to the initial memory, and proves every step is silent,
nonhalting, and closed in that region. At PCs below `p`, one of opcodes 1–7
advances one cell; at `p`, opcode 13 returns to the earlier target. Thus the
initial forward scan and the repeated cycle are both silent. The proof uses
the concrete wrapped machine semantics and zero-padded `initialState`.

The module is standalone and is not imported by the umbrella module.

## Exact coverage for length-N vectors

Distinct qualifying vectors have a unique first opcode-13 position `p`.
For `1 ≤ p ≤ min(N-2, 14)`, the first `p` cells have `7^p` choices, the jump
target has `p` choices, the opcode at `p` is fixed, and the remaining suffix
has `16^(N-p-2)` choices. If `p=N-1≤14`, the operand is zero padding, so only
target 0 qualifies and the count is `7^(N-1)`. Therefore

```text
covered(N) = Σ[p=1..min(N-2,14)] p · 7^p · 16^(N-p-2)
             + (if 2 ≤ N ≤ 15 then 7^(N-1) else 0)
fraction(N) = covered(N) / 16^N
```

| N | Covered vectors | Total vectors | Coverage |
|---:|---:|---:|---:|
| 7 | 1,478,932 | 268,435,456 | 0.550945103% |
| 9 | 371,312,354 | 68,719,476,736 | 0.540330590% |
| 16 | 99,626,868,870,537,246 | 18,446,744,073,709,551,616 | 0.540078338% |

Each predicate check scans at most `p+2 ≤ 16` cells. An ID enumerator can
group the `7^p · p` prefixes at each `p` into contiguous suffix subtrees of
size `16^(N-p-2)`; for the padded terminal case the subtree size is one.

## Why the broader variants are unsound

- Allowing a conditional jump before `p` means the claimed straight-line
  reachability can fail. `[14, 4, 0, 13, 0]` starts at opcode 14 with reset
  R0=0, jumps to cell 4, and halts without reaching the opcode 13 at cell 3.
  A control-flow proof is needed for conditionals.
- Allowing STORE invalidates the immutable-code argument. `[11, 0, 13, 0]`
  stores reset R0=0 into cell 0, advances to the opcode 13 at cell 2, then
  jumps back to the now-zero cell 0 and halts.
- Treating every earlier byte address as an instruction boundary is unsound
  when two-byte instructions are allowed. `[8, 0, 13, 1, 0]` executes OUTPUT
  at PC 0, then jumps from PC 2 to cell 1, which is the OUTPUT operand and is
  zero; it halts there. The raw target is earlier, but not an earlier
  instruction boundary.
- Allowing opcode 8 also breaks a silent-cycle conclusion:
  `[8, 10, 13, 0]` outputs on every return to PC 0.

These examples motivate the narrow opcode set in this first proof candidate.

## Verification

Verified with `lake build Formalisation.BackwardJumpR5`, full `lake build`,
and `git diff --check`. No umbrella import or C/Metal code was changed.
