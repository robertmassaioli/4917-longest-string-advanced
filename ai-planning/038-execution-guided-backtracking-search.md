# Execution-guided backtracking search

**Created:** 2026-12-12

## Status

Superseded by [proposal 039](039-demand-driven-backtracking-search.md). A C
prototype of this post-run access-mask partitioning approach was briefly
implemented as `4917-backtracking-search`; the command now implements the
demand-driven algorithm from proposal 039. The existing C++ `--generalize`
search remains available as a comparison.

## Goal

Explore the exact program space with depth-first backtracking while avoiding
separate simulations for programs that provably have the same execution. Keep
search totals, termination counts, best score, winner count, and first winner
exact. Start with a small C implementation that calls the existing machine
through its public C ABI.

## Search representation

A node is a partial program: some in-length memory cells have fixed nibble
values and the rest are free. Cell zero is fixed to a value from 1 through 15,
which excludes the already-known immediately-halting zero prefix. The node's
representative assigns zero to each free cell and is evaluated with exact cycle
detection and conservative memory-access tracking.

Let `T` be the free cells touched by that execution. The representative stands
for the class in which every cell in `T` is zero; free cells outside `T` can
take any nibble value. They cannot change the run because the complete trace
did not read, fetch, or write them. This class is counted once, then the
remaining assignments are partitioned by the first cell in `T` that differs
from zero. Each differing value creates a child node, which is explored
recursively. A changed cell may change control flow, so each child is simulated
and backtracked independently.

The child partition is disjoint and complete: a remaining assignment belongs
to the child for its first touched cell with a nonzero value. Cells not touched
by a trace remain wildcards in that child's descendants.

## Exact aggregate accounting

If a certified class has `k` wildcard cells, it represents `16^k` programs.
Static score-zero pruning excludes programs with no OUTPUT (8), STORE (11), or
STORE-indirect (12) opcode. When the representative contains none of those
opcodes, exactly `13^k` members are statically pruned; otherwise none are.
Termination and winner counts are multiplied by the remaining class size.
The representative is the smallest program ID in its class, preserving the
lexicographically first tied winner.

The public evaluator reports a 16-bit access mask, so the C prototype only
branches on free cells within the declared program length. The leading cell is
fixed in every root, which keeps aggregate counts within `uint64_t`, including
for length 16.

## Interfaces and first implementation

Build the standalone experimental command with the normal CMake build. Run it
with a length from 1 through 16:

```sh
cmake --build c-impl/build/make-release --target 4917-backtracking-search
c-impl/build/make-release/4917-backtracking-search --length 4
```

The command emits the common `4917-search-v2` result fields plus
`simulated_representatives` and `backtracked_regions`. It uses
`i4917_evaluate_candidate_with_accesses` from `machine.h`; it does not fork or
modify the emulator implementation.

## Correctness conditions

The algorithm is exact only when the access mask includes every location that
can affect instruction selection, operands, indirect reads, and writes for the
complete halt or detected cycle. If evaluation fails, the search must stop or
fall back to an all-accessed mask so that no free cell is generalized. The
recursive children must fix earlier touched cells to the representative value
and branch the current cell over every other nibble exactly once.

## Evaluation plan

First compare every aggregate result field against ordinary exhaustive search
for small lengths. Then compare against the existing `--generalize` path and
measure representative count and elapsed time at lengths where both complete.
The C prototype is useful only if it preserves exact results and its simpler
control flow or lower overhead improves the search. No performance claim is
made yet.

## Open questions

- Should this remain a standalone C experiment, or become a stable public
  search API after correctness and performance comparisons?
- Should future backtracking use additional proven bounds, such as partial
  execution-state constraints, or keep access-certified equivalence as its
  only pruning rule?
