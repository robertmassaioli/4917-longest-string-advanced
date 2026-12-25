# Rules for sound program generalisation

This note records the current Lean-backed rules for deciding whether a
generalised program pattern may safely stand in for all programs it matches.

## Meaning of a pattern

A cell constraint is either `wildcard` or `oneOf values`. A memory matches a
pattern when every fixed or restricted cell satisfies its constraint. A
wildcard therefore ranges over all 16 nibble values.

For a pattern to be **sound**, Lean must prove a universal statement over every
matching memory, not just replay the seed program's execution:

```text
for every matching memory, execution has the same declared outcome
```

The outcome must be explicit. The current `SoundMemoryPattern` uses exact
output values and HALT. The generalizer uses a weaker outcome, how the program
ends plus its output-character count, which is proved separately in
`Formalisation/CellChoices.lean`.

## Rules currently proved

1. **Fixed entry HALT.** If cell 0 is `0`, execution halts immediately with
   empty output; all other cells are irrelevant. The new pattern theorem
   `entryHaltPattern_sound` proves this for every matching memory.
2. **One-byte silent instruction followed by HALT.** If cell 0 is in
   `{1,2,3,4,5,6,7}` and cell 1 is `0`, execution halts after two steps with
   empty output. Every later cell may be a wildcard. This includes opcode 7
   (NOP). Register changes from opcodes 1–6 do not matter because HALT follows
   before any register can be observed.
3. **ADD followed by HALT.** This is the specific `{1}, {0}, *, …, *` instance
   of the broader rule above.
4. **PRINT 0 followed by HALT.** If cells 0–2 are `[8,0,0]`, the machine
   emits the single character `0` and halts. Cells 3–15 can vary freely.
   `printZeroThenHaltPattern_sound` proves the exact output and termination
   for every matching memory. The server uses this certificate for the
   `8000000` seven-nibble prefix: its nine-nibble suffix cannot affect that
   trace, and the family is below the known two-character candidate `[8,F,0]`.
5. **Same-width LOAD register swap in the observed LOAD/PRINT/HALT shape.**
   In `[9 or 10, 0, 8, x, 0, …]` for `x ∈ {10,…,15}`, either LOAD opcode
   reaches the same PRINT and HALT, and every suffix after cell 4 is unused.
   Lean proves the exact emitted value is `x` and the character score is 2.
   This specifically certifies replacing `9,0` with `10,0` in the observed
   program. The proof is `loadRegisterChoice_outputTrace`.

These results are in `Formalisation/UnusedSuffix.lean` and are checked by
`lake build`.

## The general rule used by the generalizer

`Formalisation/CellChoices.lean` models `i4917_candidate_cell_choices`
(`c-impl/src/machine.cpp`), the rule behind the web page's Generalize view, and
proves it for every program and every combination of allowed values:

- `halting_sound`: if the program halts, every variant halts after the same
  number of steps and prints the same number of characters.
- `looping_sound`: if the program loops, no variant ever halts.

Each idea in the rule has its own theorem:

| Idea | Theorem |
| --- | --- |
| A cell that is never read can hold anything | `unread_free` |
| So can a cell that is overwritten before it is read | `overwritten_unused` |
| So can a cell only loaded into a register that is never used | `unused_load_free` |
| A cell that is only printed can hold any value with as many digits | `printed_choices`, `printed_same_class` |
| Which opcodes can replace each other when R0 or R1 is never used | `swappable_opcodes` |
| Swapping one-cell operations changes nothing that matters | `oneCell_step` |
| Swapping LOAD R0 and LOAD R1 changes nothing that matters | `twoCell_step` |
| A register the analysis reports as unused cannot affect the run, even though ADD and SUB mix R1 into R0 and LOAD R0 clears that | `unused_r0_irrelevant`, `unused_r1_irrelevant` |
| Cells read as data stay the same | `data_same` |
| Every instruction keeps the original and the variant in step | `step_related` |
| Allowed values can be combined | `halting_sound`, `looping_sound` |
| A loop needs two laps of analysis, and two are enough | `two_laps_suffice`, `one_lap_is_not_enough` |

**What is not proved.** The theorems are about the Lean model, not the C++
code. For a loop they assume that the analysis runs for two laps after a
repeated state. The C++ does this because its evaluator goes round once more
after detecting the repeat; that was checked by reading the code, and a case in
the `cell-choice-equivalence` test guards it. That test also runs the variants
the C++ allows, and the model gave the same choices as the C++ on 8,129 random
programs. For loops, the variant is
only proved never to halt; what it prints may differ.

## Counterexample found in the Haskell generalizer

The Haskell output for the all-zero seed allowed entry opcodes
`{1,2,3,4,5,6,9,10}`, fixed cell 1 to `0`, and wildcarded the rest. That
generalization is unsound. Opcodes 9 and 10 consume two cells, so they skip
cell 1 as an instruction and continue into the wildcard tail.

Lean verifies this matching counterexample:

```text
[9, 0, 8, 15, 0, …]
```

It executes LOAD R0 from address 0, then reaches OUTPUT 15. The seed
`[1, 0, 0, …]` halts with no output. This disproves soundness both for exact
output and for output-character score. See theorem
`historicalHaskellPattern_unsound` in `Formalisation/UnusedSuffix.lean`.

The Haskell generalizer has since been removed (proposal 050) and replaced by
the rule proved above. It had a second fault: it let a printed cell take any
digit even when the same value also decided a jump. `printed_and_used_is_fixed`
shows this for `[9, 3, 8, 0, 15]`. The old tracking of R1 is still described by
`Formalisation/R1Consumption.lean`.

## Rules for future generalizer changes

1. **Prove all assignments.** A seed trace is evidence for one memory only.
   Emit a wildcard or `oneOf` constraint only when a proof covers every
   matching memory.
2. **Respect instruction width.** A replacement that changes PC advance can
   make later cells become operands or instructions. One-byte and two-byte
   instructions are not interchangeable without a proof for their whole
   continuation.
3. **Track all observable dependencies.** Instruction fetches, operands,
   indirect reads, branch decisions, output values, and output widths can
   affect behavior. Stores and self-modification must be included too.
4. **Treat registers as live until proved otherwise.** A register update is
   irrelevant only if every matching continuation proves it cannot affect a
   later output, branch, address, or memory write.
5. **Prove the stopping behavior.** A bounded run that has not halted is not a
   termination proof. Cycles need a cycle proof; HALT-based suffix wildcarding
   needs a proof that every matching execution reaches that HALT first.
6. **Keep the proof with the pattern.** The generator should return a pattern
   and a Lean-checkable certificate. If it cannot construct the proof, it
   should retain the original cell constraint.
7. **Preserve search accounting.** If a proven family is skipped, its exact
   candidate multiplicity and effective program lengths still need to be
   accounted for by the search coordinator.

## Current limits

The general rule looks at how one program runs, so it only allows changes that
keep every step in line with the original. It does not find variants that work
for other reasons, such as two different values that happen to reach the same
branch.
