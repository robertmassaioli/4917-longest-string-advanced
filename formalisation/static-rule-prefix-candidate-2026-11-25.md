# Short reset-prefix candidate: R2–R4 and R6

This note records candidate B's exact static coverage and the proof scope in
[`Formalisation/ResetPrefixRules.lean`](Formalisation/ResetPrefixRules.lean).
It does not add a measurement or change the shared campaign scorecard.

## Exact coverage

For a uniformly selected length-`N` nibble vector, there are `16^N` candidates.
The rules depend only on the first two or three nibbles, so the formulas below
hold for each `N ≥ 3` (including 7, 9, and 16).

| Rule | Fixed prefix condition | Covered candidates | Fraction |
|---|---|---:|---:|
| R2 | `m0 ∈ {8,9,10,11,12,15}`, `m2 = 0` | `6 × 16^(N−2)` | `6/256 = 2.34375%` |
| R3 | `m0 ∈ {13,14}`, `m1 = 0` | `2 × 16^(N−2)` | `2/256 = 0.78125%` |
| R4 | `m0 ∈ {11,12}`, `m1 = 2` | `2 × 16^(N−2)` | `2/256 = 0.78125%` |

The per-rule exact counts at the campaign lengths are:

| N | Total | R2 | R3 | R4 | R2 ∩ R4 | R2 ∪ R3 ∪ R4 |
|---:|---:|---:|---:|---:|---:|---:|
| 7 | 268,435,456 | 6,291,456 | 2,097,152 | 2,097,152 | 131,072 | 10,354,688 |
| 9 | 68,719,476,736 | 1,610,612,736 | 536,870,912 | 536,870,912 | 33,554,432 | 2,650,800,128 |
| 16 | 18,446,744,073,709,551,616 | 432,345,564,227,567,616 | 144,115,188,075,855,872 | 144,115,188,075,855,872 | 9,007,199,254,740,992 | 711,568,741,124,538,368 |

R3 is disjoint from R2 and R4 because its first opcode is 13 or 14. R2 and
R4 overlap exactly when `m0 ∈ {11,12}`, `m1 = 2`, and `m2 = 0`, giving
`2 × 16^(N−3)` candidates (`1/2048 = 0.048828125%`). The union is
`158 × 16^(N−3)` or `79/2048 = 3.857421875%`. All three rules require a
nonzero `m0`, so they do not overlap the existing first-cell-zero skip.

## Prefix subtree skipping

With lexicographic base-16 candidate IDs, R3 and R4 each identify two fixed
two-nibble prefixes. Each prefix is one contiguous subtree containing
`16^(N−2)` IDs. R2 fixes `m0` and `m2` but leaves `m1` free; for each of its
six `m0` choices and sixteen `m1` choices, the fixed three-nibble prefix is a
contiguous subtree of `16^(N−3)` IDs. This gives 96 prefix subtrees for R2.

The R2/R4 intersection is counted once when computing the union. An
implementation can suppress duplicate accounting by assigning overlapping
IDs to R2 before R4, or by subtracting the exact intersection above. These
predicates permit subtree skips after inspecting at most three leading
nibbles; they do not require scanning the full candidate.

## Lean proof scope

`r2_second_instruction_halts` proves the second executed instruction halts
for every listed opcode under the reset-register condition, with exact first
step output (`OUTPUT` emits the operand; the other cases are silent).
`output_nibble_decimal_width_le_two` bounds its decimal character score by 2.
`r3_fixed_silent_loop` proves a silent fixed point, and
`r3_runFuel_never_halts` proves every finite run exhausts fuel at the same
state without output. `r4_store_then_halt` proves the STORE writes zero to
cell 2, leaves the PC at 2, and the next instruction halts silently. No C++
or Metal implementation is included in this proof candidate.

## R6: jump to a zero cell

`r6_jump_to_zero_halts_silently` is stated over an arbitrary 16-cell memory.
It requires PC zero, opcode 13 or 14 in cell 0, the operand value in cell 1
to designate a cell containing zero, and R0 zero when the opcode is 14. The
first step sets PC to that target without output; the second step executes
HALT without output. `r6_targets_zero_and_one_impossible` proves that targets
0 and 1 cannot satisfy the target-zero predicate: cell 0 contains opcode 13
or 14, while selecting 1 as a target would require cell 1 to equal zero and
one simultaneously. `r6_broadening_to_targets_zero_and_one_fails` gives
concrete counterexamples to dropping the target-zero requirement: target 0
loops at opcode 13, and target 1 executes opcode 1 rather than HALT. The Lean
module also includes length-seven and length-nine `initialState` examples
whose targets (15 and 12) lie in the implicit zero padding.

Coverage over length-`N` candidate vectors differs from coverage over fully
arbitrary 16-cell memories because cells at addresses `N` through 15 are
zero-padded. The target nibble can be any address 0 through 15; only targets
2 through 15 can qualify. Targets 2 through `N−1` are inside the candidate
and require a zero at the selected cell. Targets `N` through 15 are padding
and qualify automatically. Thus for `3 ≤ N ≤ 16`:

`R6(N) = 2 × ((N−2) × 16^(N−3) + (16−N) × 16^(N−2))`.

The first term counts targets inside the candidate; the second counts targets
in the zero padding. Exact counts are:

| N | Total candidates | In-program target cases | Padded target cases | R6 total | Fraction |
|---:|---:|---:|---:|---:|---:|
| 7 | 268,435,456 | 655,360 | 18,874,368 | 19,529,728 | `149/2048 = 7.275390625%` |
| 9 | 68,719,476,736 | 234,881,024 | 3,758,096,384 | 3,992,977,408 | `119/2048 = 5.810546875%` |
| 16 | 18,446,744,073,709,551,616 | 126,100,789,566,373,888 | 0 | 126,100,789,566,373,888 | `7/1024 = 0.68359375%` |

For length 16, this agrees with the `0.684%` estimate in the campaign table.
For shorter candidates, padding makes larger targets automatically zero, so
the coverage is much higher. The padded cases are identifiable from the
two-nibble prefix (`m0 ∈ {13,14}` and `m1 ≥ N`) and form contiguous suffix
subtrees per opcode. In-program target cases require reading `m[m1]`; their
target address may be anywhere in the candidate, so they are not generally
one prefix subtree and may need a dynamic indexed check. The exact rule
therefore remains valid for arbitrary memories while its cheap subtree
coverage is concentrated in the padding cases.
