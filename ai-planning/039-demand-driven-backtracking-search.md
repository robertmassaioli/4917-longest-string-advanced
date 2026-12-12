# 039: Demand-driven backtracking over unset memory

**Status:** Initial C command implemented; aggregate parity checked through length 6
**Created:** 2026-12-12

## Goal

Search by executing a partially specified program. Choose an initial nibble only
when execution first needs its value, retain those choices while the program
modifies its runtime memory, and stop a branch at HALT or an exact cycle. A
terminal branch represents every assignment to initial cells that execution
never needed. This shares execution prefixes and avoids simulating complete
programs that differ only in irrelevant initial memory.

The first deliverable is a new native search command with its search engine
written in C. It must reproduce the existing search aggregates on practical
small lengths and report measured runtime against ordinary search, cursor
search, and region generalization. Multicore and GPU work follow a correct
single-thread implementation. No speedup or practical length-16 completion is
assumed.

This proposal describes the user's execution-driven algorithm. Proposal
[038](038-execution-guided-backtracking-search.md) describes a different first
prototype: evaluate a zero-filled representative to completion, obtain its
access mask, and partition the remaining assignments afterward. That method
restarts execution at each representative. Here a child resumes exactly where
an unknown initial value became necessary.

## Two kinds of knowledge

For declared length `N`, cells `0..N-1` begin with unknown initial values. Cells
`N..15` begin as known zeroes, matching the loader. Registers and PC begin at
zero. The search keeps the following information separately:

| Information | Meaning | How it changes |
| --- | --- | --- |
| Initial assignment mask and initial nibbles | Constraints on the candidate program's original contents | A first read of unknown runtime memory adds a chosen nibble; stores never change it |
| Runtime known mask and runtime nibbles | Values execution can currently read without a choice | Reads bind unknown values; stores set the target known and replace its current value |
| PC, R0, R1, output count, logical steps | Current execution state | One completed instruction changes them according to the processor contract |
| Cycle detector and DFS frames | Search bookkeeping | Updated along a branch and restored for its siblings |

The runtime known mask is monotone along a branch. A cell never becomes unknown
because it is overwritten. Its original candidate nibble may nevertheless
remain unconstrained: a store before the first read destroys the relevance of
that original value. Therefore one mask cannot serve both purposes.

For example, `11,2,?` stores reset `R0=0` into cell 2 and then executes that
zero as HALT. Cell 2 becomes known at runtime without any branch over its
original nibble. For length 3, this one path represents all 16 programs
`[11,2,x]`. Each has the same execution; the original `x` is still part of its
candidate identity and contributes to its multiplicity.

## Execution and choice points

A partial step returns one of `STEPPED`, `NEED_VALUE(address)`, `HALTED`, or
`ERROR`. `NEED_VALUE` must leave the instruction unexecuted: no register, PC,
output, or logical-step changes may have occurred. Resolving the requested
value updates runtime memory, runtime knownness, and the initial assignment.
The instruction can then be retried. Restarting a decode is cheap for this
16-cell machine and avoids storing partially executed instructions.

Resolve reads in semantic order:

1. Read the instruction at PC. If it is unknown, request that cell.
2. Resolve the next-cell operand only for instructions that consume it.
3. LOAD resolves the memory cell addressed by the operand. OUTPUT uses the
   operand value directly. STORE resolves the operand address, then writes the
   register without reading the target's old value.
4. Execute the complete instruction, wrapping addresses and arithmetic modulo
   16 and counting decimal output characters exactly as the current machine.

The first version may resolve operands for both taken and untaken conditional
jumps, matching the existing conservative operand footprint. Avoid eagerly
reading the next cell or indirect target for arithmetic, NOP, HALT, or STORE.
The public `i4917_step` implementation eagerly computes some unused values;
using its actual memory reads as demand events would introduce unnecessary
choices. A partial C interpreter must follow semantic dependencies explicitly.
Eliding the operand of an untaken conditional jump is a later, separately
checked reduction.

At `NEED_VALUE(a)`, iterate through `0..15`. A child sets `a` in both the
runtime known mask and initial assignment mask and continues from the paused
instruction. The same initial nibble remains recorded if a later store changes
runtime cell `a`. A future read sees its current value without a second choice.
All 16 children are disjoint and cover the parent's family.

If cell zero is chosen as zero, the machine immediately halts. Every other
initial cell can remain unknown, so the branch represents `16^(N-1)` complete
programs. To preserve existing aggregate conventions, the implementation may
account for this family as the existing zero-prefix skip and explore roots
with the first nibble `1..15`. The conceptual search still covers the whole
space.

Unknown cells at HALT are not necessarily unreachable by PC alone: they were
not needed as instructions, operands, or LOAD data before termination. Cells
whose original values were overwritten may have been reached later. Their
initial values are equally free.

## Exact cycles with bounded memory

A repeated execution state proves that all future behavior repeats. Compare
PC, both registers, runtime knownness, and all known runtime nibbles. Normalize
unknown nibble storage to zero before comparing, or mask it out. Exclude output
and logical-step counters: an output-producing loop must still be detected.
Self-modifying memory is part of identity.

Use a constant-space detector. The first C prototype uses Floyd's tortoise
and hare on a deterministic segment. If either runner reaches an unresolved
read, discard the speculative detector state and replay the segment from its
start with one concrete runner; that replay finds the earliest branch point
in execution order. The hare never chooses a value or changes the program
family. If Floyd proves a cycle, replay the prefix and one period to preserve
exact output-overflow behavior. Cycle identity includes runtime knownness and
self-modified memory, but excludes output and logical-step counters.

Resetting the detector at every newly assigned initial value is automatic
because each child starts at its paused execution snapshot. Resetting after a
write grows runtime knownness is also safe. A reset can delay detection, but
knownness grows at most 16 times along a path. Once choices and knownness stop
changing, an infinite run eventually repeats within the remaining finite state
space. Online Brent is a later alternative that may avoid speculative replay;
benchmark it against this branch-safe Floyd implementation.

At an exact cycle, no future first read of an unknown initial value can occur
on the repeated path. The remaining original wildcard cells are irrelevant to
termination and the family can close immediately. Cycle output is ineligible
for a finite winning score. A step budget expiring, integer overflow, or a
resource limit is unresolved; none is a cycle proof. Instrumentation counters
and detector doubling must be checked or saturated safely rather than wrap in
a way that changes correctness.

## Bounded DFS and restoration

The first C prototype uses depth-first recursion only at a `NEED_VALUE` choice
point. Each child receives a copy of the paused execution state, requested
address, initial assignment mask, and original nibble values. Once that child
returns, the parent tries the next value. It never recurses per instruction;
an execution loop handles each deterministic segment. Every recursive call
assigns one previously unassigned in-length cell, so depth is at most `N`,
which is at most 16. This fixed bound prevents unbounded nesting while keeping
the first implementation small.

An iterative loop with an explicit stack of at most `N` decision frames is a
straightforward alternative if avoiding C recursion is preferable. Each frame
would save the complete paused state, requested address, and next sibling
nibble; exhausted frames are popped. For 16 cells, snapshot copies are a
predictable first implementation. Search stack memory is `O(N * state_size)`
and does not grow with executed instruction count, candidate multiplicity, or
loop period. Time can still be enormous: bounded memory does not remove the
exponential number of choices or very long transients.

An undo log can later replace snapshots, but stores and the cycle detector
must restore correctly. For 16 cells, snapshot copies may be faster and easier
to verify. Measure rather than assuming the more complex form wins.

## Exact families and compatibility with existing totals

At a terminal node, let `k` be the number of in-length original cells absent
from the initial assignment mask. Its family contains `16^k` candidate vectors,
including original cells overwritten before reading. Do not derive `k` from
runtime knownness. The terminal outcome and, for HALT, output-character score
apply to the entire family.

The current search excludes the zero-prefix family and statically skips
programs containing no initial nibble in `{8,11,12}`. Preserve that reporting
policy when comparing results. If any fixed initial nibble is in that set,
none of the family is statically pruned. Otherwise `13^k` members are pruned.
The included multiplicity is `16^k - pruned`. Update halted, cycled, unresolved,
and tied-winner totals using this included count, while recording static skips
separately. Runtime memory is not the source of this static predicate.

The numerically smallest original program in a family fills free initial
cells with zero. If that member fails the static filter, the smallest included
member sets the rightmost free cell to 8 and leaves other free cells zero.
Choose the minimum original candidate ID across winning families; execution
order of choices does not imply lexicographic candidate order. Preserve the
existing positive-score threshold and empty-winner convention.

Length 16 has `2^64` original vectors. Use the current decimal-string result
conventions and an explicit wide count or exclusive-end representation for
that total. Processing nonzero first-nibble roots keeps each terminal family
at most `16^15` and their entire domain at `15 * 16^15`, which fits `uint64_t`.
Check sums and diagnostic counters instead of assuming those counters cannot
overflow. Candidate ID construction must use the original assignments and
lexicographic nibble order, independently of runtime memory packing.

## C interfaces and command integration

Keep the first engine native and written in C. Provide small interfaces with
explicit ownership and error states, for example:

```c
/* Proposed shape; exact names may follow the implementation's conventions. */
partial_step_result partial_step(partial_machine *machine);
bool bind_initial_value(search_state *state, unsigned address, unsigned value);
bool search_backtracking(unsigned length, search_result *result);
```

`partial_step` exposes the address needed before executing an instruction;
`bind_initial_value` accepts only currently unknown in-length runtime cells;
`search_backtracking` owns its fixed-capacity DFS frames and exact aggregation.
Cycle detection and counters remain internal. Keep a pure step boundary so
an independent differential harness can compare concrete execution with the
canonical evaluator.

Use the standalone experimental command `4917-backtracking-search --length N`
for the C implementation. It becomes the demand-driven algorithm described
here; update its documentation and emit an algorithm identifier so it is clear
that the earlier proposal-038 representative algorithm has been superseded in
this executable. Keep the existing `4917-cpp search` modes available as
baselines. Link C and C++ only at a narrow ABI boundary and enable C in CMake
even when tests and benchmark targets are disabled.

Emit the common `4917-search-v2` aggregate fields plus an algorithm identifier
and diagnostics: decision points, terminal families, backtracked regions,
transition work including speculative cycle detection, cycle comparisons,
maximum decision depth, and elapsed CPU time. The initial benchmark records
end-to-end wall time externally; a later harness can add peak memory and
separate logical instructions from speculative transition work. Distinguish
represented candidates from simulated steps. A budgeted or interrupted mode
must label incomplete coverage explicitly; it cannot reuse an exhaustive
result flag.

## Correctness obligations

- Initial family constraints describe exactly the original program vectors
  represented by the branch. Backtracking restores them and runtime state.
- Before every completed instruction, every value that can affect that
  instruction is known. No unknown placeholder affects control or output.
- A first read partitions a family into 16 disjoint children. A first write
  constrains current memory while preserving all original target values.
- For any complete candidate consistent with a branch, execution up to that
  point agrees with the canonical processor, including self-modification,
  address wraparound, output scoring, and HALT step counting.
- Terminal families are disjoint and their weighted sum covers the declared
  domain, including the explicitly reported skip policies.
- Cycle classification requires a repeated complete execution identity;
  limits and failures remain unresolved. Winner witnesses replay as HALTED
  with the same score through the canonical evaluator.

## First experiments and acceptance

First compare fully bound C steps with the canonical evaluator, including
operand aliasing, store-to-PC, store-to-operand, wraparound, output loops,
self-modifying HALT, and unknown cells overwritten before reading. Add focused
search cases proving the immediate-HALT family and the STORE example above.
Then compare every aggregate field and first winner for lengths 1–4 against
ordinary search, extending to length 5 and higher only while completion remains
practical. Check the identity that terminal-family coverage equals the entire
nonzero-prefix domain before and after static filtering. A matching best score
alone does not establish equivalent search results.

Benchmark Release builds on the same machine with the same compiler settings
and one CPU thread first. Compare ordinary `search`, `search --generalize`,
`search --generalize-cursor`, and the updated C backtracking command. If the
proposal-038 implementation is retained in an isolated build, compare it too
and record its exact revision.
Record complete command lines, commit, compiler, CPU, repetitions, all exact
result fields, wall time, CPU time, peak resident memory, decision depth,
terminal families, and transition work. Use median and range of several runs
for practical lengths; report interrupted larger lengths as partial progress.
Cold startup can dominate tiny searches, so use longer repeated searches or
measure process startup separately. Do not project an observed short-length
speedup as a length-16 runtime estimate.

The first acceptance condition is exact result agreement. The second is a
reproducible timing table, including cases where demand-driven search loses.
Publish the crossover lengths and the workloads that explain them. Shared
prefixes and write-before-read cells may save substantial work; snapshots,
partial decode retries, detector resets, and branch-heavy interpretation can
cost more than packed whole-candidate evaluation on short programs.

### Initial measurement

The Release build was measured on an Apple M4 Pro. For lengths 3–5, each mode
was run five times as a separate process; the table reports median elapsed
wall time and min–max range. These short runs include process startup. Length 6
was run once per mode as an exploratory parity and runtime check.

| Length | Candidate exhaustive | Access-region `--generalize` | Cursor `--generalize-cursor` | Demand-driven C |
| ---: | ---: | ---: | ---: | ---: |
| 3 | 2.10 ms (1.83–2.58) | 1.98 ms (1.91–3.00) | 1.98 ms (1.86–2.82) | 1.87 ms (1.75–2.03) |
| 4 | 3.17 ms (2.75–3.86) | 4.73 ms (4.43–5.04) | 4.21 ms (4.15–4.54) | 7.93 ms (6.71–7.95) |
| 5 | 20.24 ms (19.38–21.27) | 33.11 ms (32.88–33.21) | 32.17 ms (31.36–32.23) | 77.67 ms (74.67–82.40) |

At length 6, one run took 0.348 s for candidate exhaustive, 0.541 s for
access-region, 0.515 s for cursor, and 1.451 s for demand-driven C. Every
aggregate field, including the first winner, matched across all four modes at
lengths 3–6; the demand-driven command also matched lengths 1–2. At length 6 it
closed 8,815,185 terminal families after 9,402,848 backtracked regions. The
prototype is competitive at length 3 but slower from length 4 through 6;
sharing execution does not yet offset its branch, replay, and per-transition
costs as the search grows. These measurements show no crossover through length
6. They are local results, not a prediction for larger lengths.

## Improvements after the first comparison

**CPU parallelism.** Expand a shallow frontier into disjoint partial states,
then give each worker its own bounded DFS stack and local aggregates. A fixed
first-nibble split is simple but may be unbalanced; a bounded work queue and
work stealing can distribute deeper subtrees. Detaching work must carry the
full initial family constraints and a valid continuation. Resetting the cycle
detector at that continuation is safe. Merge integer totals and minimum
winning IDs deterministically. Measure queue overhead, split depth, worker
utilization, throughput, memory, and scaling before choosing a default.

**GPU execution.** Dynamic choices and highly variable loop lengths cause
lane divergence and irregular work generation. Start with CPU-created
frontiers and bounded GPU continuation batches, then return unresolved states
to CPU workers or later batches. A bounded batch proves neither a cycle nor
inferiority. Preserve initial assignment masks, runtime known masks, output
counters, and family ownership across transfers. Compare against the existing
Metal backend including transfer and scheduling costs. A GPU queue needs
capacity checks and spill handling so overflow never loses families.

**Interpreter and detector variations.** Compare packed nibble memory with
byte cells, snapshots with undo logs, Brent with correctly implemented Floyd,
and semantic omission of unused conditional operands. Measure transition work
as well as elapsed time. A capped hash table may recognize short cycles sooner,
but its memory cap must fall back to a correct constant-space detector.

**Stronger sharing.** Memoize proven equivalent continuation states only with
a cache key and result that preserve output deltas, initial-family constraints,
and candidate multiplicity. Two paths with equal current memory can represent
different original candidates and accumulated output. A cache hit must not
lose their coverage or incorrectly merge their winner counts. Begin with a
bounded cache as an experimental mode, compare against uncached exact totals,
and retain the simple engine as the reference.

**Search ordering and proof pruning.** Rank sibling values using observed
structure or known winners to discover good candidates earlier, while keeping
all siblings for exhaustive coverage. Add score bounds or pruning only when a
sound proof excludes every represented original candidate. Such heuristics
may improve time to a record without improving time to exact completion;
report both measures separately.

**Persistence and distribution.** Serialize a versioned frontier and completed
family totals for checkpoint/restart. Retried work must be deduplicated by a
stable family identity, not by runtime state alone. This is a later integration
with the repository's distributed allocator; the first C experiment needs no
server, storage, or AWS changes.
