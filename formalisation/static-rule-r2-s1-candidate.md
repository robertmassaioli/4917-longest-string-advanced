# S1 candidate: decoded straight-line score budget

## Lean result

`Formalisation/StraightLineR2S1.lean` formalizes the S1 termination result and
the score-certificate interface. The termination theorem reuses
`NoStorageOrLoopProgram` and `shortProgram_eventuallyHalts`: for a zero-padded
program of declared length `N ≤ 14`, execution halts if every instruction
boundary reached by the linear decoder has opcode 0–10. Opcodes 8, 9, and 10
consume two cells; their operand is unrestricted data and is skipped even when
it contains an opcode value such as 11–15. Reached opcodes 11–15 are rejected.
Cells at and beyond the declared length are zero padded and therefore HALT.
In particular, a two-byte instruction at `N-1` reads the padded zero operand
and advances to the padded HALT at `N+1`.

For the score result, Lean checks the budget function

```text
B(N, pc) = if pc < N then 2 * ceil((N - pc) / 2) else 0
```

where `ceil(x/2)` is computed as `(x + 1) / 2`. The public executable
certificate `checkStraightLineBudget` delegates to `verifyStaticPCBudget` with
this budget. The generic checker enumerates every PC and both register values;
it checks memory preservation, successor closure in the supplied `allowed`
boundary set, and `stepOutputCharacterScore + B(nextPC) ≤ B(pc)`. Therefore a
successful certificate plus `allowed 0 = true` proves every finite halting
run's character score is at most `2*ceil(N/2)`. The Lean theorem combines
that score result with unconditional termination under the decoded safety
predicate.

**Limit:** the current Lean result does not derive `allowed` from the program,
nor does it prove that every decoded-safe program's generated set passes the
generic certificate. The checker is concrete and evaluable, but its universal
PC/register enumeration is likely too expensive as a production per-candidate
recognizer. A cheap decoder plus a direct proof that its path satisfies this
potential remains to be added before treating the score bound as unconditional
for all S1-admitted programs.

The closed output bounds are 8 characters for N=7 and 10 for N=9. For N=16,
the arithmetic bound is 16, but the S1 termination theorem explicitly does
not apply: a two-byte instruction at cell 14 wraps to PC 0.

## Exact raw decoded-set counts

For an exact count of the conservative decoder set, classify each vector by
its first HALT or by its initial sequence of safe instruction boundaries.
Let `A(n)` count length-`n` vectors accepted by a linear, non-wrapping scan.
For lengths through 14, this gives `A(0)=1`, `A(1)=11` (opcodes 0–10; a
two-byte instruction at the last declared cell uses the fixed padded
operand), and for `2≤n≤14`:

```text
A(n) = 16^(n-1) + 7*A(n-1) + 48*A(n-2)
```

The terms represent HALT with arbitrary unused suffix, one-byte opcodes 1–7,
and two-byte opcodes 8–10 with any operand nibble. For N=16 use the
position-sensitive non-wrapping recurrence `D_N(i)`: set `D_N(i)=1` when
`i≥N`; otherwise add `16^(N-i-1)` for HALT, add `7*D_N(i+1)` only if `i<15`,
and add `3*o*D_N(i+2)` only if `i+2<16`, where `o=16` when `i+1<N` and `o=1`
for a padded operand. This explicitly rejects successors that wrap at cell
14 or 15. It yields the table below:

| N | accepted vectors | total vectors | raw fraction |
|---:|---:|---:|---:|
| 7 | 62,329,931 | 268,435,456 | 23.2197% |
| 9 | 13,684,542,331 | 68,719,476,736 | 19.9136% |
| 16 | 3,064,202,583,528,413,095 | 18,446,744,073,709,551,616 | 16.6111% |

The N=16 count additionally rejects an executed one-byte instruction at cell
15 and any executed two-byte instruction at cells 14 or 15, because those
successors wrap. It is an exact count for the *conservative non-wrapping
syntactic set*, not a theorem that all such runs halt on the N=16 machine.

## Cross-check against R7 and first-cell-zero

R7 excludes values `{8,11,12}` from every declared cell, leaving 13 choices
per cell. First-cell-zero fixes cell 0 to zero and leaves 16 choices in each
remaining cell. Their exact intersection therefore has `13^(N-1)` vectors.
The independent decoded-set recurrence for S1 ∩ R7, for N≤14, is
`Q(0)=1`, `Q(1)=10`, and
`Q(n)=13^(n-1)+7*Q(n-1)+26*Q(n-2)`: HALT leaves an R7-safe suffix, one-byte
opcodes have 7 choices, and two-byte opcodes 9/10 have 2×13 operand choices.
First-cell-zero is a subset of S1 (it halts immediately); its intersection
with S1 ∩ R7 is the same `13^(N-1)`.

| N | R7 count `13^N` | first-cell-zero count `16^(N-1)` | R7 ∩ first-cell-zero | S1 ∩ R7 (N≤14) |
|---:|---:|---:|---:|---:|
| 7 | 62,748,517 | 16,777,216 | 4,826,809 | 21,348,460 |
| 9 | 10,604,499,373 | 4,294,967,296 | 815,730,721 | 3,182,119,438 |
| 16 | 665,416,609,183,179,841 | 1,152,921,504,606,846,976 | 51,185,893,014,090,757 | — |

The arithmetic cross-checks `13^(N-1)` against the intersection formula
`(13/16)^N × 16^N × 1/13`, and the S1 ∩ R7 values against the recurrence above.
No R7 overlap is subtracted from S1 raw coverage here: the empirical 11.54%
and 10.90% campaign estimates are incremental estimates from the campaign's
candidate distribution and its actual pruning predicate, not these uniform
vector counts.

## Conservative executable checker

`checkFullMemoryOpcodesAtMost10` checks every one of the 16 memory cells and
accepts only when every nibble is at most 10. Its Lean soundness theorem proves
this full-memory predicate implies `NoStorageOrLoopProgram`, then reuses
`shortProgram_eventuallyHalts` and `shortLinear_static_score_bound`. Thus an
accepted program of declared length at most 14 is proved to halt and to score
at most 30 characters.

This checker is conservative: it rejects opcode values 11–15 even when they
occur only as skipped operands or in unreachable cells. It is an executable
sufficient condition for the semantic safe class, not an exact implementation
of the reachable-boundary decoder. The earlier `checkStraightLineBudget` remains
a generic certificate interface with a supplied allowed-PC set; generation
and proof of an exact decoder set are still open.

The full-memory check admits exactly 11 choices per declared cell (padding is
zero), hence `11^N` vectors. Its overlap with R7 is `10^N`: from the 11 safe
values, R7 additionally removes opcode 8; 11 and 12 were already excluded.
Its overlap with first-cell-zero is `10^(N-1)`. The exact R7/first-cell-zero
intersection remains `13^(N-1)` as above. These counts are independently
checked by the Lean theorem `fullMemory_coverage_and_overlap_counts` for the
listed sizes.

| N | checker accepted `11^N` | share | checker ∩ R7 `10^N` | checker ∩ first-cell-zero `10^(N-1)` |
|---:|---:|---:|---:|---:|
| 7 | 19,487,171 | 7.2595% | 10,000,000 | 1,000,000 |
| 9 | 2,357,947,691 | 3.4313% | 1,000,000,000 | 100,000,000 |
| 16 | 45,949,729,863,572,161 | 0.2491% | 10,000,000,000,000,000 | 1,000,000,000,000,000 |

## Lean-checked unsafe extensions

- Length 15: the imported `wraparoundCounterexample` has fourteen NOPs and
  OUTPUT at cell 14. At PC 14 it emits the padded operand's zero and wraps to
  PC 0, so straight-line progress no longer implies termination.
- Allowing unconditional jumps: `[13, 0]` jumps from PC 0 to itself forever.
- Allowing STORE: `[10,8,12,4,0,10,0,0,8]` loads 8 into R1, stores it over
  cell 4, then the next instruction at cell 4 is newly created OUTPUT. The
  static immutable-memory argument no longer applies.

These counterexamples and the advertised length budgets are checked in the
standalone Lean module. No C++ or Metal changes are included.
