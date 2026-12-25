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
output values and HALT. Search may later use a weaker outcome such as
termination class plus output-character count, but that is a different
equivalence relation and needs its own proof.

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

The Haskell generalizer has since been removed (proposal 050). Its replacement,
`i4917_candidate_cell_choices` in `c-impl/src/machine.cpp`, is more
permissive than the rules described here, and these proofs do not cover it:

- Loading R0 clears the record that R0 includes R1. The flag proved here is
  sticky.
- ADD and SUB count as writing only R0, not both registers.
- Any cell that is executed, and otherwise only loaded into an unused register,
  can change opcode, not just the proved `[9 or 10, 0, 8, 10..15, 0, …]` shape.
- Output ranges also apply to cells loaded into an unused register, and to
  programs that cycle.

Its evidence is the `cell-choice-equivalence` test, which runs the variants it
allows, not a proof. The rest of this section describes the Haskell version, which filters dead-register substitutions by both the
registers proven dead by the whole-run analysis and the original instruction
width. It allows one-cell silent opcodes 1–7 and two-cell LOAD opcodes 9–10
only when their register effects are dead. A register value used only in a
combination is considered dead when the resulting R0 is never consumed. The
mixed code/data exception is currently limited to the proved entry shape
`[9 or 10, 0, 8, 10..15, 0, …]`; other mixed-use cells stay fixed. This allows
the observed `9` ↔ `10` swap and the one-cell NOP substitution while
preventing the demonstrated one-cell-to-two-cell substitution and changes to
live registers. The Lean results certify the documented execution shapes;
they do not yet prove every trace-based wildcard or substitution the Haskell
generalizer can produce. Those still need universal soundness checks.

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

The Lean code proves the rules above and the concrete Haskell counterexample.
It does not yet prove a general trace-footprint algorithm, symbolic register
analysis, loop generalisation, or soundness of every pattern produced by the
Haskell implementation. Those require further proof-producing rules.
