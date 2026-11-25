# Static pre-run rules: hill-climb round 3

## Campaign definition

- **Base / current best:** `codex/static-pre-run-rules-round2` at `e606a24`.
- **Campaign branch:** `codex/static-pre-run-rules-round3` in the
  `static-pre-run-rules-round3` worktree.
- **Target:** find a new Lean-verified static rule that reduces exact search
  wall time while preserving the exhaustive winner set and accounting.
- **Evaluator:** CPU full search at length 7 and Metal full search at length
  9; three serial runs per candidate, compare medians. Winner capture remains
  enabled for Metal.
- **Guardrails:** each skipped class needs a Lean theorem or Lean-checked
  output upper bound; exact winner/result and accounting fields must match;
  full Lean build, Release build, and all six CTest checks must pass.
- **Acceptance:** at least 2% median wall-time improvement on one backend,
  no more than 1% regression on the other, and exact result/counter agreement.
- **Budget:** at most 3 rounds and 3 Luna implementation candidates per round;
  stop after two consecutive rounds without a qualifying improvement. Metal
  benchmarks run serially on the shared GPU.
- **Landing:** this campaign branch only. No merge to `main` and no push.

## Fresh baseline

The campaign starts at `e606a24`, the round-2 branch with no uncommitted
changes. Before timing, `zsh -ic 'lake build'` passed (27 jobs), and the
Release CMake build plus all six CTest checks passed.

| Evaluator | Runs (seconds) | Median | Exact result |
|---|---|---:|---|
| CPU length 7 | 3.972924, 4.005465, 4.021250 | 4.005465 | score 172; 26 winners; `[1,8,10,14,4,1,15]` |
| Metal length 9 | 59.937135, 59.948383, 59.817355 | 59.937135 | score 678; 1 winner; `[8,8,13,1,14,5,2,6,15]` |

Each CPU run was exhaustive with 193,736,532 simulator candidates,
57,921,708 statically pruned, zero errors, and 26 tied winners. Each Metal
run was exhaustive with 54,635,740,788 simulator candidates, 9,788,768,652
statically pruned, zero errors, and a 311-entry provisional candidate log.
The Metal command used `--gpu-step-limit 256` and wrote each log to a separate
temporary file under `/tmp`.

## Idea-generation and implementation protocol

An Astra agent is preparing ten new static-analysis ideas, explicitly
screened against round-1 checks S1–S10 and the retained R7 leading-zero score
bound. After reviewing the ideas, select at most three promising, distinct
candidates. Each Luna implementation agent gets its own worktree based on
this campaign branch and a bounded proof/implementation task. Candidate
branches are benchmarked serially against the fixed baseline, then accepted
or rejected using the criteria above. Failed branches/worktrees are retained
for auditability.

## Astra-generated candidate board

Coverage below is an estimate over uniform program vectors, not a measured
speedup; recognizer restrictions and overlap reduce the realized count.
Candidates 1–3 were selected for the first implementation round.

| # | Candidate idea | Proof / safety conditions | Expected opportunity and cost |
|---:|---|---|---|
| 1 | Decode candidate memory with a fixed SWAR nibble permutation instead of a length-dependent loop. | Prove equivalence to the current encoding for every valid ID and length; special-case length 16 and preserve zero padding. | Applies to every candidate; fixed mask/shift work may help CPU and Metal. |
| 2 | In immutable memory with exactly one `OUTPUT` nibble, bound every halting score by 512. | No `STORE`; prove each visit to the sole output address has a distinct `(R0,R1)` key (256 keys), and each output adds at most two characters. Prune only below an incumbent strictly greater than 512. | Raw no-STORE/exactly-one-8 opportunity about 10.8% at length 9, before incumbent and overlapping checks; low-cost bit masks; expected mainly on Metal length 9. |
| 3 | Quotient safe programs by independent modulo-16 register negations. | Prove stepwise bisimulation; recognize immutable, LOAD/STORE-free programs with safe instruction/data roles; handle stabilizers and expand winner orbits. | Up to 75% of a restricted class with at least one `OUTPUT` removed; raw conservative class estimate about 6.1% at length 7 and 4.1% at length 9. Decode once per family. |
| 4 | Collapse initial memory bytes overwritten before any read. | Prove relational prefix convergence; account for instruction fetches, operands, control dependencies, and indirect reads. | Each certified killed byte reduces 16 initial values to one; template discovery cost, likely amortized. |
| 5 | Merge initial `LOAD` operands that address equivalent zero-padded cells. | Prove continuation noninterference for the operand cell; reject suffixes that later read or overwrite it differently. | Raw upper opportunity about 6.25% at length 7 and 4.69% at length 9 before safety restrictions. |
| 6 | Remove the unobserved operand of an initially untaken `JNZ`. | Reset `R0=0` makes the first branch fall through; prove the operand cell is never later observed or fetched as code. | Raw upper saving 5.86% before continuation restrictions; prefix-family check. |
| 7 | Solve recognized single-counter loops by modular arithmetic. | Prove body summary and first-hit solution of `r0 + k*d = 0 mod 16`; reject extra branches, memory ops, and alternate entries. | Unknown coverage; a small structural check may replace many simulated iterations. |
| 8 | Canonicalize commuting register instructions within safe basic blocks. | Lift existing instruction commutation to whole-program behavior; prove no jump enters the block and code bytes are not read as data. | Potential factorial reduction for restricted register blocks; role analysis may be costly. |
| 9 | Specialize the first reset-state transition in the enumerator. | Prove each specialized successor equals one ordinary machine step and preserve exact cycle bookkeeping and winner logging. | Applies to all candidates after leading-zero pruning; one dispatch and bookkeeping step saved. |
| 10 | Reorder GPU lanes within original batches by static execution class. | Prove permutation/inverse is bijective and scatter results back to original slots; preserve batches and aggregate order. | Applies to all GPU candidates; may reduce divergence, but bucketing overhead can erase gains. |

## Candidate results

Every candidate must preserve the complete result and accounting contract,
including ties and provisional winner capture. Failed worktrees are retained.

### Candidate 1: fixed SWAR nibble decoding — accepted

The CPU aggregate path and Metal kernel now build initial memory using a fixed
staged nibble reversal and padding shift. Lean proves the lane permutation;
checks cover exhaustive IDs for lengths 1–4, positional basis nibbles at
lengths 1 and 16, and 20,000 randomized IDs across lengths 1–16.

The campaign worktree passed `cd formalisation && lake build`, the Release
CMake build, and all six CTests, including the Metal differential test. The
three full-search runs were serial and exhaustive with unchanged accounting
and winners:

| Evaluator | Baseline median | Candidate runs (seconds) | Candidate median | Change |
|---|---:|---|---:|---:|
| CPU length 7 | 4.005465 s | 3.603368, 3.580417, 3.445796 | 3.580417 s | **10.61% faster** |
| Metal length 9 | 59.937135 s | 59.091853, 59.221420, 59.063077 | 59.091853 s | **1.41% faster** |

CPU length 7 retained 193,736,532 candidates, 57,921,708 static prunes,
score 172, and all 26 winners. Metal length 9 retained 54,635,740,788
candidates, 9,788,768,652 static prunes, score 678, the unique winner
`[8,8,13,1,14,5,2,6,15]`, and 311 provisional JSONL entries in every run.
Both backends exceed or meet the no-regression guardrail, and CPU exceeds the
2% improvement threshold; retain this candidate.

### Candidate 2: immutable single-OUTPUT score cap — accepted

The recognizer requires exactly one memory nibble equal to `8` and no `11` or
`12` anywhere in memory. Lean proves the scan predicate from all 16 cells,
proves that no STORE keeps memory fixed, constructs the 256 possible
`(R0,R1)` keys at the unique OUTPUT PC, and derives a strict score bound from
the reset state. The Metal shader applies the skip only when the incumbent is
strictly greater than 512, so tied candidates remain eligible. The full Lake
build and all six CTests passed after integration.

The candidate was measured with SWAR already enabled. Its three Metal length-9
runs took 55.152182, 55.057292, and 54.830989 seconds (median 55.057292 s),
6.83% faster than SWAR alone and 8.14% faster than the round baseline. The
CPU path is unchanged by this Metal-only rule; its 3.580417 s length-7 median
remains the applicable result. Metal statically pruned 13,809,129,256
candidates, including 4,020,360,604 beyond R7. Search accounting remained
exhaustive: 50,615,380,184 simulated plus 18,104,096,552 skipped equals the
68,719,476,736 search space; there were zero errors. Score 678, the unique
winner `[8,8,13,1,14,5,2,6,15]`, and its presence in the winner log were
preserved. The log still had 311 provisional entries; their set/order can
differ because the sound bound suppresses below-incumbent provisional records.

### Round 2: next candidates

The next attempts use the accepted SWAR and single-OUTPUT-cap branch as their
baseline. The evaluator reference is CPU length 7 at 3.580417 s and Metal
length 9 at 55.057292 s. Candidates selected from Astra's board are:

| Idea | Candidate | Lean / safety obligation |
|---:|---|---|
| 4 | Collapse initial cells overwritten before any read. | Prove memory convergence for a certified prefix and a whole-program read-set/noninterference condition. |
| 5 | Merge initial LOADs to equivalent zero-padded addresses. | Prove the operand cell is never subsequently observed or modified in a distinguishable way. |
| 9 | Specialize the reset-state first transition. | Prove exact successor-state equivalence and preserve step/cycle accounting. |

These are separate Luna worktrees. Their experiments will be measured serially;
the round-2 baseline includes both accepted round-1 changes.

### Round 2 outcomes

| Candidate | Lean / implementation result | CPU length 7 median | Metal length 9 median | Decision |
|---|---|---:|---:|---|
| 4: overwrite-before-read | Proved a narrow first-STORE equivalence for a target cell `c ≠ 0,1`; no search integration because equivalent IDs need representative expansion and exact winner accounting. | — | — | Keep proof; no pruning |
| 5: LOAD padding | Proved one short equivalent pair and a STORE/re-entry counterexample to a broad padding-address rule. | — | — | Keep proof/counterexample; no pruning |
| 9: reset-step specialization | Lean theorem `initialStep_eq_step`; explicit CPU first-transition implementation and all-opcode differential tests. Full Lean build and all six CTests passed. | 3.511366 s (1.93% faster) | 54.908980 s (0.27% faster) | Reject: below the 2% threshold |

The reset-specialization commit was reverted additively from the campaign
branch after measurement; its original experiment branch remains intact. Its
exact result fields and winners matched. The round-2 campaign branch retains
only the accepted round-1 search optimizations.

### Round 3: final candidate set

Round 2 had no qualifying improvement. The final bounded round will try:

| Idea | Candidate | Lean / safety obligation |
|---:|---|---|
| 6 | Remove the operand of an initially untaken JNZ. | Prove and recognize that the operand cell is never observed later. |
| 7 | Solve recognized single-counter loops using modular arithmetic. | Prove the loop summary, first-hit solution modulo 16, and exact output bound. |
| 10 | Reorder GPU lanes within each batch by static execution class. | Prove a bijective permutation/scatter and preserve exact IDs, accounting, and winner capture. |

This is the last round under the three-round campaign budget. GPU performance
measurements will remain serial.

### Round 3 outcomes

| Candidate | Lean / implementation result | CPU length 7 median | Metal length 9 median | Decision |
|---|---|---:|---:|---|
| 6: initially untaken JNZ operand | Proved equivalence for the narrow `[15, operand, 0]` form; counterexample shows a return to PC 0 with nonzero R0 exposes the operand. No general recognizer. | — | — | Keep theorem/counterexample; no pruning |
| 7: modular single-counter loop | Proved exact first return after 16 summarized `+1` or `−1` modulo-16 updates and exact fixed-width output accounting. No bytecode path recognizer. | — | — | Keep theorem; no integration |
| 10: GPU lane transpose | Lean proves the 16×16 transpose and inverse. Per-ID and winner-capture differential checks pass; Release build and all six CTests pass. | 3.580417 s (CPU unchanged) | 50.917414, 50.883309, 50.850063 s; median 50.883309 s | **Accept: 7.58% faster than round 2** |

The lane schedule changes GPU lane assignment only for complete full-size
batches and scatters each result back to its original slot. Length-9
accounting remained exact: 50,615,380,184 simulated candidates plus
18,104,096,552 skipped equals the 68,719,476,736 search space; zero errors.
The score remained 678 with unique winner
`[8,8,13,1,14,5,2,6,15]`; all 311 provisional capture entries were present.
The final median is 15.10% faster than the fresh round-1 R7 baseline of
59.937135 s. CPU length 7 remains 10.61% faster than its round-1 baseline.

## Final retained campaign state

The campaign branch retains three performance changes:

1. Fixed SWAR candidate-memory decoding (CPU and Metal).
2. Lean-certified immutable single-OUTPUT score cap (Metal).
3. Lean-checked Metal lane transpose with original-slot result scatter.

Round-2 reset-step specialization was reverted after falling below the
threshold. The other explored rules remain as Lean proofs, narrow examples,
or counterexamples without search integration. All campaign changes remain on
`codex/static-pre-run-rules-round3`; nothing was merged to `main` or pushed.

### Candidate 3: register-negation orbit quotient — incomplete

No search quotient was integrated. A Lean-checked counterexample shows why
global opcode rewriting is unsafe: `[3,8,3,0]` outputs literal `3`, while
naively negating R0 rewrites it to `[5,8,5,0]` and outputs `5`. A role-sensitive
recognizer, whole-run conjugacy theorem, stabilizer handling, and winner-ID
orbit expansion remain open. Keep the candidate worktree as the failed
implementation attempt; do not use it for pruning.

### Candidate 4: initial-cell overwrite — proved narrow instance, no integration

`Formalisation.OverwriteKill` proves that if two initial states agree except
at cell `c`, have the same registers and PC 0, and both execute `STORE R0`
with operand `c`, then the first `step` is identical when `c` is neither cell
0 nor cell 1. The `runFuel_storeR0_overwrite_equiv` theorem proves identical
`RunResult`s for every positive fuel. The proof includes the actual instruction
fetch and operand semantics. Equality of the complete post-step state then
covers every later branch, instruction fetch, indirect `LOAD`, and
self-modifying write without a separate read-set approximation.

This is a proof-only candidate. Collapsing the 15 noncanonical values of `c`
would require the searcher to reproduce tied winner counts and the earliest
winner ID from the representative. The current CPU and Metal enumerators
account for every candidate ID independently and do not retain an equivalence
class result cache. Skipping those IDs would therefore break the exact result
contract, so no search pruning was integrated. For a length-`N` vector with
`N ≥ 3`, the narrow class has `(N−2)/256` of all candidates before accounting
for the 15/16 collapsible values; at lengths 7 and 9 this is 1.95% and 2.73%
class coverage. A future implementation would need checked winner-alias
accounting and should benchmark the cache/expansion cost before adoption.

### Candidate 6: initially untaken JNZ operand — narrow theorem, no integration

`Formalisation.UntakenJnzOperand` proves that for the three-cell form
`[15, operand, 0]`, changing the operand leaves the halted/out-of-fuel status
and output trace equal for every fuel. Reset R0 makes the first JNZ fall
through to PC 2, where the zero opcode halts before the operand can be fetched
again. The theorem intentionally compares observable run results rather than
the final states, whose memories still retain their different cell-1 values.

The broad rule is unsafe if execution returns to PC 0 after R0 becomes
nonzero. The Lean counterexample compares `[15,2,3,13,0]` with
`[15,4,3,13,0]`: both initially fall through, increment R0, and jump back to
PC 0; then the formerly ignored operand sends the JNZ to different PCs.
Therefore any broader recognizer needs to establish that PC 0 is never
re-entered and that cell 1 is not otherwise observed. No search pruning was
integrated: the proved class is only the narrow immediate-halt case, and a
skip there would not demonstrate a worthwhile search speedup while requiring
accounting changes.
