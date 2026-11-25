# Short reset-prefix candidate: R2–R4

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
