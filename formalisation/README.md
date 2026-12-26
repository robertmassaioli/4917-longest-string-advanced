# 4917 formalisation (Lean 4)

This project contains an executable Lean model of the 4917 processor and
machine-checked control-flow and termination theorems.

`Formalisation/Machine.lean` models a complete machine state (16 memory cells,
two registers, and the PC), one instruction step, and execution for a bounded
number of steps. It includes arithmetic modulo 16, PC wrapping, operand reads,
loads and stores, conditional and unconditional jumps, output events, and HALT.
`initialState` loads a list of nibbles into zero-padded memory. Output is kept as
events because it does not affect future machine state or termination.

`Formalisation/PC.lean` proves an abstract lemma: a path made entirely of
strictly increasing PC transitions cannot return to an earlier PC
(`no_forward_cycle`). `Formalisation/Termination.lean` contains the concrete
linear-reachability model and proves `shortProgram_eventuallyHalts` for
programs of length at most 14 with no reachable STORE or jump opcode. The
machine module also proves `zeroOpcodeHalts` and `runFuel_zeroOpcode_halts`.
`Formalisation/Counterexamples.lean` contains the length-15 wraparound example
and its Lean-checked properties.

`Formalisation/ZeroOpcodePruning.lean` records the precise pruning claims for
zero opcodes. `firstCellZero_halts` proves that a zero in cell 0 makes every
reset execution halt on its first instruction (the claim needs no minimum
program length because short lists are zero-padded). For a zero in cell 1,
`reachingCellOneZero_halts_next` proves the conditional claim: if the
deterministic state sequence reaches PC 1 while that memory cell is still zero,
the next instruction halts. It does not prove that PC 1 is reached or that the
cell remains unchanged; for example, the first instruction can jump over it,
or a STORE can overwrite it before a later visit. The checked example
`skipsSecondCell` uses an unconditional jump from PC 0 back to PC 0 and loops
there, despite its second cell being zero.

The module now formalizes the finite pigeonhole step. Given a list that covers
the states at every visit through its length, `machine_halts_or_repeats_within_cover`
proves either a HALT occurs in that interval or two non-HALT visits have the
same complete `MachineState`. `repeated_state_visits_cycle` proves that equal
visits remain equal at every later offset. The example
`skipsSecondCell_finiteCover_repeat_or_halt` checks the result for the one-state
self-jump loop.

The theorem is conditional on the supplied list covering those visits. This
module does not construct an exhaustive cover of every machine configuration
or prove its size. Mathematically, there are `16^19` configurations (16 memory
nibbles, two register nibbles, and the PC), so the usual unconditional
repeat-or-halt argument applies; formalizing that exact bound still requires
an exhaustive finite encoding of the function-valued memory. The Lean
finite-cover result therefore remains conditional and does not itself justify
unconditional pruning for arbitrary cell-1-zero programs.

The stronger reset prefix `memory[1] = memory[2] = 0` has an exact checked
case split in `reset_twoZero_caseSplit`. If cell 0 contains opcode 13 or 14,
the first transition returns to the identical state without output; opcode 14
takes that branch because reset `R0` is zero. `reset_twoZero_loop_forever`
proves every subsequent state is the same and every step is silent and
non-HALT. For every other opcode, `reset_twoZero_halts_nonJump` proves that
execution halts within two instructions with output character score at most
one. The only possible output is opcode 8 at cell 0, which emits the zero in
cell 1 before the zero at cell 2 halts. Thus, in a search for halting
programs, if the incumbent score is greater than one, candidates with this
two-zero prefix cannot tie or improve it. A zero in cell 1 alone still gives
only the conditional `reachingCellOneZero_halts_next` result: execution need
not reach cell 1, and other cells may permit further execution after it.

`Formalisation/MonotoneOutput.lean` defines finite runs using the concrete
machine `step` function and proves an accounting lemma: a run starting at PC
0 whose PC strictly increases prints at most 30 decimal characters. This
bound uses the whole 16-cell address space, so it also allows forward jumps
and stores. OUTPUT advances by two cells and emits at most two characters;
the terminal HALT may be at PC 15. A comparison theorem then rules out a
monotone run whenever a known score exceeds 30.

The exhaustive-search explainers report maxima of 32, 62, 93, 172, and 482
characters for lengths 4–8. Lean verifies that each number exceeds 30, so,
assuming those exhaustive-search maxima, no program achieving them can have
a strictly increasing PC run. The search results themselves are not yet Lean
proofs of optimality; formalizing the exhaustive maximum claims would be a
separate step.

The Lean model's `Fin 16` types enforce valid nibbles and addresses. Conformance
comparisons with Haskell therefore concern valid machine states, matching the
processor contract; Haskell's `Word8` record fields can also represent invalid
values that the Lean state type intentionally excludes.

## Haskell behavior check

`step` uses `pcAdd` for both the wrapped operand address (`PC + 1`) and the
post-instruction address (`PC + 2`). The explicit Lean boundary theorems cover
these cases:

| Lean result | Haskell regression case |
| --- | --- |
| Operand at PC 15 is cell 0; next PC is 1 | “fetches a two-byte operand from address zero when the opcode is at PC 15” |
| Operand at PC 14 is cell 15; next PC is 0 | “fetches a two-byte operand at cell 15 and wraps the next PC” |
| One-byte PC 15 increment wraps to 0 | “wraps one-byte instructions from PC 15 to PC 0” |

The Haskell `ProcessorPropertySpec` also compares `Processor.stepProgram` with
an independent list-based stepper, including every opcode at every PC and
wrapped operand addresses. Run that focused suite from `haskell-impl/`:

```sh
stack test cli4917:test:spec --test-arguments=--match=boundary
```

These are executable conformance checks against the same valid-state behavior;
they are not yet a machine-checked equivalence proof between Lean and Haskell.

The length-15 counterexample `wraparoundCounterexample` is fourteen NOPs
followed by OUTPUT. At PC 14, OUTPUT reads padded cell 15 and advances by two
modulo 16, returning to PC 0. The theorem `wraparoundCounterexample_step_at_pc14`
checks that this step is not HALT, emits zero, and wraps PC to zero.

For length at most 14, `shortProgram_eventuallyHalts` now proves the corrected
claim: if no instruction reached by a linear scan from PC 0 is a STORE or jump,
execution eventually reaches HALT. `LinearReach` advances by one for opcodes
1–7 and by two for opcodes 8–15; the safety condition rules out 11–15 at reached
positions, while operand cells skipped by opcodes 8–10 may contain any nibble.
The proof shows each non-HALT step strictly increases PC below 14, preserves
memory, and therefore cannot wrap. At PC 14 or 15 zero padding supplies HALT.
The exact number of fixed-length search vectors covered at each size is in
[`SEARCH_SPACE.md`](SEARCH_SPACE.md).

The project uses Lean's standard library only; Mathlib is not needed for this
first lemma.

## Executable static budget certificates

`Formalisation/PreRunChecksC.lean` turns the `StaticPCBudget` proof obligation
from `PreRunChecksB.lean` into a finite Boolean checker. Given a program, an
allowed-PC set, and a proposed remaining-output budget for each PC, it checks
every register pair at every admitted PC and verifies memory preservation,
successor closure, and the score inequality. The theorem
`verified_budget_bounds_run` proves that an accepted certificate bounds every
halting run from reset. The examples prove acceptance of the `[8, 10, 0]`
certificate with score bound 2 and rejection of the same certificate with an
incorrect bound of 1.

This is a checker for a supplied certificate; it does not yet generate the
allowed-PC set or budgets from arbitrary input programs. See
[`pre-run-checks-c.md`](pre-run-checks-c.md) for details and commands.

## Instruction reordering

`Formalisation/EffectCommutation.lean` states a reusable sufficient condition
for decoded effects to commute. Each effect declares its read and write
footprints, proves that its writes and output depend only on its reads, and
proves that it leaves all other locations unchanged. If each effect's writes
avoid the other effect's reads, their writes are disjoint, and their output
traces commute, `independent_effects_commute` proves equality of the complete
final store and exact output sequence in either order. The silent-effects
corollary handles the common case where neither instruction emits output; a
separate lemma proves that a fixed literal output commutes with any silent
effect satisfying its read/write contract.

This is a semantic framework rather than an automatic opcode classifier: a
future machine bridge still needs to give each decoded 4917 instruction a
correct footprint and prove its implementation satisfies the footprint laws.
The result applies after operands and instruction identities are fixed; it
does not itself justify moving encoded bytes around branches, jump targets,
operand aliases, or self-modifying stores. `SafeSwaps.lean` retains those
separate program-layout caveats.

`Formalisation/InstructionCommutation.lean` gives an exact result for the
one-byte, silent register instructions (opcodes 1–7). Of their 49 ordered
pairs, precisely eight fail to commute for all register values (four
unordered pairs): ADD or SUB on R0 paired with INC or DEC on R1. In every
other pair, the final register values
are identical in either order. The proof exhaustively checks the 16×16
register-state space and proves that these effects match `Machine.step`.
Lean also proves concrete noncommuting witnesses for all four conflict pairs,
each starting at `(R0, R1) = (0, 0)`. Separate lemmas show the pattern behind
the table: every pair among ADD/SUB/INC_R0/DEC_R0 commutes, INC_R1 and DEC_R1
commute, independent INC/DEC operations on opposite registers commute, and
NOP commutes with every instruction in the group.
LOAD/STORE pairs with register updates, STORE pairs, HALT, and jumps are not
yet given an exact pairwise classification; their memory, operand, and
control-flow dependencies need additional rules.

The same module now also models literal OUTPUT as an observable effect.
`literalOutput_commutes_with_silent` proves that printing a fixed value
commutes with any deterministic silent data-state update, including register
or memory changes. Two OUTPUT instructions commute exactly when their literal
values are equal, because emitted output order is observable. The concrete
machine example proves that `[OUTPUT 5, INC_R0]` and `[INC_R0, OUTPUT 5]` end
with equal registers and PC and emit `[5]`. For an encoded program, the moved
instructions must both execute and any STORE must leave the OUTPUT opcode and
operand intact until fetched.

The same theorem applies to literal OUTPUT paired with a decoded LOAD R0 or
LOAD R1. `step_loadR0_effect` and `step_loadR1_effect` connect those effects to
the concrete two-byte machine instructions. The module also proves that LOAD
R0 and LOAD R1 commute at arbitrary addresses, since both read unchanged
memory and write different registers. An end-to-end example reorders OUTPUT 5
with LOAD R0 from cell 10 and confirms the same registers, PC, and output.

`Formalisation/SafeSwaps.lean` makes the scope of those results explicit. A
certified swap preserves the final data state and exact output sequence for
two decoded effects run consecutively. It lifts the exhaustive register table
to observable effects, proves the recurring length-10 pairs SUB R0 / INC R0
and ADD R0 / DEC R0 safe, and retains the literal OUTPUT / silent-effect and
LOAD R0 / LOAD R1 cases. It also proves a counterexample: swapping OUTPUT 5
with HALT changes the program's output when execution starts at the pair.

This supports adding commutation-aware grouping to the generalization
algorithm, but it does not justify freely reordering bytes in a candidate
program. The current generalizer traces one concrete program and finds the
other values each cell could hold; it does not compare programs modulo
instruction order. A safe extension would canonicalize *decoded adjacent
instruction effects* only when a certificate applies and the control-flow
analysis establishes that both execute consecutively, no jump enters the
middle or revisits the changed cells, and no STORE changes either instruction
before fetch. Variable-width instructions must be moved as whole opcode-plus-
operand blocks, with operand references and jump targets accounted for. The
new Lean module verifies the local effect rules, not this whole-program
control-flow side condition, so a generalizer should not yet use
these lemmas to merge arbitrary programs or prune search branches.

`Formalisation/CellChoices.lean` proves that generalizer sound for every program,
with one theorem for each idea it uses. See
[`GENERALISATION_SOUNDNESS.md`](GENERALISATION_SOUNDNESS.md).

## Maximum-output proof work

Three additional modules formalize parts of the maximum-output argument:

- `Formalisation/Length123Optimality.lean` proves that a read-only, strictly
  increasing halting run on inputs of lengths 1, 2, and 3 scores at most 1, 2,
  and 3 characters respectively. It also proves these bounds are attained by
  `[8]`, `[8,10]`, and `[8,10,8]` within that run class. This is not yet an
  unrestricted optimum proof: jumps can loop even in short programs, and
  stores can change padded instructions. The explicit run hypotheses matter.
  In particular, `length3_returns_to_entry_after_two_steps` verifies that
  `[3,15,0]` (INC R0; JNZ 0) returns to PC 0 after its first two steps.
- `Formalisation/OutputScoreClasses.lean` proves the exact score classes:
  values 0–9 each contribute one character, while values 10–15 each contribute
  two. Replacing corresponding values in an already-produced output trace
  within the same class preserves its score. It does not prove that changing
  a program's operand preserves its execution path. A concrete length-2 family
  `[8,x]`, `10 ≤ x`, is proved to halt with score 2.
- `Formalisation/RegisterLoopBounds.lean` proves a symbolic countdown for the
  two-register recurrence used by a representative length-8 winner. It shows
  the concrete program `[1,8,10,14,4,2,4,15]` halts with 241 outputs of 10 and
  score 482. This proves attainability and explains that loop family; it is
  not an upper bound over all length-8 programs.

The full claims that the observed winner scores for every length 1–8 are
maximal over all programs remain open. In particular, the current results do
not yet rule out a better program using a different control-flow or
self-modifying pattern.

## Install Lean on macOS

Lean is installed and versioned through `elan`. In Terminal, run the official
installer:

```sh
curl https://elan.lean-lang.org/elan-init.sh -sSf | sh
```

Accept the default installation option. If the current Terminal session does
not find the new commands, load elan's PATH setup:

```sh
source "$HOME/.elan/env"
```

Check the installation:

```sh
elan --version
lean --version
lake --version
```

The first project command will download Lean 4.35.0 as selected by
`lean-toolchain`:

```sh
cd /path/to/4917-longest-string-advanced/formalisation
lake build
```

To use the editor, install [Visual Studio Code](https://code.visualstudio.com/)
and its official [Lean 4 extension](https://marketplace.visualstudio.com/items?itemName=leanprover.lean4),
then open the `formalisation` folder (the folder containing `lakefile.toml`).
The extension shows Lean's messages and proof state as you edit
`Formalisation.lean`.

## Useful commands

Run these from `formalisation/`:

```sh
lake build                 # Check and build the Lean project
lake env lean Formalisation.lean  # Check the public module directly
```

## Tree search

`Formalisation/TreeSearch.lean` proves the ideas behind `c-impl/src/tree_search.hpp`,
which searches neighbouring programs together:

| Idea | Theorem |
| --- | --- |
| Cells a run never reads cannot change it | `undecided_cells_irrelevant` |
| A closed region with no HALT and no store to its own control cells runs forever | `region_never_halts` |
| Returning to the same known cells, registers and address is a loop | `partial_repeat_never_halts` |
| A block of instructions is one linear update of the registers | `Block.start`, `Block.extend_describes` |
| Every loop jumps back, stays put or wraps (GPU searches) | `every_lap_has_a_landmark` |

These cover the ideas, not the C++ code. `4917-range-search-check` and
`c-impl/tests/test_range_search.cpp` compare the code with running every program alone.
