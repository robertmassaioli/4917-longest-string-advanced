# CPU search with access-certified regions

## Status

Implemented as an experimental CPU search option, --generalize. The default
search path remains the baseline for side-by-side comparisons.

## Goal

Skip execution of program variations whose differences cannot affect the
representative program's execution or output. This must work for untouched
cells anywhere in the declared program, not only a run of zeroes at the end.
Search totals, termination counts, best output, tied winner count, and the
first winner must remain exact.

## Region representation

A search region fixes selected memory cells to chosen nibble values and leaves
the other in-length cells free. Cell zero is fixed to each value 1 through 15,
matching the existing search's exclusion of the leading-zero prefix.

For each region, the CPU search runs its representative with every free cell
set to zero and records a conservative memory-access mask. The mask includes
instruction fetches, semantically used operands, indirect load locations, and
store destinations. When a cycle is detected, the trace completes one cycle
before accepting the access mask, so cells touched only later in that cycle
are included. An error or an access-tracking fallback marks every cell as
accessed, which prevents an unsafe skip.

The representative certifies one equivalent class: every previously free
cell it touched is fixed to the representative's value, while all untouched
free cells remain wildcards. Those wildcard cells cannot change the execution:
they are not fetched, read as data, or written by the representative trace.
The same execution therefore reproduces the same access trace for every
member of that class.

The rest of the region is subdivided into disjoint child regions. Order the
touched free cells; for each one, create children where earlier touched cells
match the representative, this cell differs, and later touched cells remain
free. These children partition every assignment outside the certified class
exactly once. Each child is processed in turn, so a changed value that alters
execution is explored and may produce a different access mask.

For example, if a representative touches cells 0 and 2, but not cells 1 and 3,
then cells 1 and 3 remain wildcards in its certified class. The remaining
space is split into 15 children for cell 2 values 1–15 (with cell 0 fixed);
later subdivisions handle regions where a changed cell 2 value changes the
trace. This supports interior wildcards and nonzero untouched cells.

## Counting and winner handling

The size of a class with k free cells is 16^k. Static no-output/no-store
programs are still excluded from the candidate count using the existing
13-choice-per-free-cell rule. Halted, cycled, error, and winner totals are
aggregated over each class rather than incremented once per skipped program.
The minimum numeric program ID in a class is its representative, allowing the
reported first tied winner to remain the lexicographically first one even
though regions are visited in a different order from the baseline.

The representative may itself be statically pruned; it is still evaluated so
its behavior can certify the class. Static members are then subtracted from
the class's termination and winner counts as the baseline does.

## Correctness conditions

The skip is sound only if the access mask is conservative and covers the
complete halting trace or complete detected cycle. It must include every
memory location that can influence instruction selection, operand values,
indirect reads, and writes. Output count does not influence control flow. A
store destination is treated as accessed even when the written value equals
the old value. If the trace cannot be trusted, the safe behavior is to mark
all locations accessed and skip no variations.

The proof obligation is lockstep equivalence: for every member of the
certified class, the initial states agree on all cells read by the
representative; each transition therefore selects the same instruction and
operands, performs the same writes, and reaches the same next state on all
observed cells. Repeating this argument proves equal outputs and equal
halting/cycle behavior. Lean proofs are not part of runtime execution.

## CLI and observability

Run the experimental algorithm with:

    c-impl/build/make-release/4917-cpp search --length 7 --generalize --json

The ordinary result fields keep the 4917-search-v2 schema and meaning. Two
additional JSON fields report simulated_representatives and
generalized_candidates (the total size of all disjoint classes processed).
Without --generalize, the original exhaustive candidate loop is used.

## Verification

generalized-search-equivalence compares every result field that defines the
search result against baseline exhaustive search for lengths 1 through 4. The
length-7 run was also checked field-for-field and matched: 172 output
characters, 26 tied winners, first winner [1,8,10,14,4,1,15], and identical
candidate, static-prune, halt, cycle, error, and exhaustive counts.

On the Apple M4 Pro, a Release build was benchmarked with three serial runs per
mode, each using search --length 7 --json:

| Mode | Run times (seconds) | Median |
| --- | --- | ---: |
| Baseline | 4.9574, 4.8972, 4.8677 | 4.8972 |
| Generalized | 7.3423, 7.2465, 7.2217 | 7.2465 |

The generalized search took 1.48x as long (about 48% more elapsed time), so
this implementation did not produce a speedup. It simulated 129,075,945
representatives while the baseline evaluated 193,736,532 non-statically-pruned
candidates. The reduced simulation count did not compensate for access
tracking and region-management overhead. Exact length-7 result parity is
encouraging, but this implementation should not replace the baseline on
performance grounds. A future optimization should reduce the cost of tracing
and region subdivision before considering GPU work or making this the default.

## Recommendation

Keep --generalize as an experimental correctness-checked variant. Profile the
tracing and partition loop, then rerun the same baseline/generalized benchmark.
Only promote it if it preserves exact result parity and improves end-to-end
search time on representative lengths.
