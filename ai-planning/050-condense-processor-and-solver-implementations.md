# 050: Condense the processor and solver implementations

## Open questions

None currently identified.

## Decisions

Decided by Robert on 2026-12-25.

| Question | Decision | State |
| --- | --- | --- |
| Q1. How much Haskell should stay? | Only the check on C++: `Processor.hs`, the oracle and the processor tests | Done |
| Q2. Teach the web generalizer Haskell's unused-register rule first? | Yes | Done |
| Q3. Remove the three WebGPU shaders the product does not use? | Yes | Done |
| Q4. Run the web emulator on the C++ rules through WASM? | Yes | Done |
| Q5. Remove the experimental C backtracking search? | **No, it stays** | Nothing to do |
| Q6. Delete the old planning documents in the root folder? | **No, they stay** | Nothing to do |

**Status:** Implemented  
**Created:** 2026-12-25

## Goal

Have one main implementation of the 4917 rules, plus only the copies that have
a stated reason to exist. Lose no capability that someone would miss, and do
not slow down the search.

## What exists today

| Implementation | Used by | Decision |
| --- | --- | --- |
| C++ `machine.cpp`, 4 instruction switches | CLI, WASM (web and server), native app | **Keep** as the main implementation; now 2 switches |
| Metal `metal_search.mm`, 2 switches | Native app, Metal CLI | **Keep**, both |
| WebGPU `solver-search-wide-tiled.wgsl` | Web runs and speed test | **Keep** |
| WebGPU `solver-search-wide.wgsl` | Nothing loaded it | **Removed** (Q3) |
| WebGPU `solver.wgsl`, `solver-search.wgsl` | Tests, a benchmark script and the home page's diagnostics panel | **Removed** (Q3) |
| JavaScript `program-emulator.js` | Web emulator | **Replaced** with WASM (Q4) |
| C `backtracking_search.c` | Its own command only | **Keep** as research code (Q5) |
| Haskell `Processor.hs` | Differential check in CI | **Keep** |
| Haskell `TrackedProcessor.hs` and everything built on it | Haskell CLI only | **Removed** (Q1) |
| Lean `Machine.lean` | Proofs | **Keep**; the proofs depend on it |

### Why the short-length shaders could go

- The run API rejects any assignment that is not length 16.
- The speed test used length 16 whenever it measured WebGPU.
- Length 16 always goes to the tiled shader. `solver.wgsl` served lengths 1–8
  and single-program evaluation. `solver-search.wgsl` served the `search`
  message, which the app sent only for CPU speed tests.

An earlier version of this proposal said only tests and a benchmark script used
these. That was wrong: the "Evaluate one candidate" diagnostic on the home page
also used `solver.wgsl`. It now runs on the CPU only.

### Why Metal keeps two switches

They are not accidental copies. One tracks 64-bit output with overflow
checks; the other uses a compact 32-bit count for bounded batches. Merging them
could slow the GPU loop, so it is out of scope.

## Haskell commands and their replacements

This section describes the position before the work. Both gaps are now closed;
see [What was built](#what-was-built).

| Haskell command | In the web app? | Elsewhere | Lost if removed |
| --- | --- | --- | --- |
| `run` | Yes, Program emulator | C++ `run` | Nothing |
| `trace` | Yes, Program emulator, with cycle detection | No C++ trace | **Traces over 10,000 steps** |
| `generalize` | Yes, Generalize page, using C++ through WASM | C++ search has its own generalization | **The unused-register rule** (Q2) |
| `search` | No page for it; visitors search assigned length-16 ranges | C++ `search`, Metal search | Persistent cache and its statistics |
| `solve` | No | No | Nothing: task files are "not yet implemented" |
| `demo`, `optimize-demo`, `cache-demo` | No | No | Demonstrations only |

### Gap 1: long traces

The emulator stops after 10,000 steps. The length-16 program in
[`explainers/length-16.md`](../explainers/length-16.md) takes 11,078 steps and
scores 2,957, so the web app cannot trace it to the end. Haskell can.

Fix this before removing `trace`. Add a `trace` command to the C++ CLI for
complete traces, and let the emulator run past 10,000 steps while keeping only
a limited window of rows, so memory stays bounded.

`TODO.md` also asks for a Haskell command that prints a program as readable
instructions. The emulator already shows instruction names, so the C++ `trace`
command should too, and the TODO should be updated to match.

### Gap 2: unused registers

Both generalizers were run on four programs. Termination, steps and score
matched on all four.

| Program | Web pattern | Extra found by Haskell |
| --- | --- | --- |
| `1 8 A E 4 1 F` | `1 8 [A–F] E 4 1 F` | None |
| `3 8 1 0` | `3 8 [0–9] 0` | First cell can be `1`–`7` |
| `4 8 1 0` | `4 8 [0–9] 0` | First cell can be `1`–`7` |
| Length-16 program above | No free cells | None |

Haskell also treats cells after the program as free, where the web page keeps
them at zero. That is a difference in the question asked, not a lost feature:
the web page describes programs of the declared length.

## What was built

**C++ core**

- `4917-cpp trace` streams every instruction to HALT or the first repeated
  state. On the 11,078-step program its rows match the Haskell trace exactly.
- `i4917_candidate_cell_choices` reports the values each cell can start with
  without changing how the program ends or how many characters it prints.
- `i4917_step_flat` exposes one instruction to WASM.
- `i4917_step`, `i4917_run_bounded` and `advance_execution` share one inlined
  `execute_instruction`, so the rules are written out twice instead of four
  times. The packed search loop keeps its own copy, because it is the fast path
  and also tracks which cells were used.
- The old and new versions gave identical results on 4,000 random programs in
  native code and 24,000 length-16 programs in WASM. Native, WASM and length-6 search speeds were the same
  within normal variation.

**Generalizer**

The rule was not copied as it stood, because Haskell's output-digit rule was
wrong for some programs. For `9 3 8 0 F` it allowed any digit in cell 3, but 5
makes the program loop. The new rule tracks how each starting value is used.

- Its test runs the allowed variants, alone and combined, for every program up
  to length 4 and 96,000 longer random ones.
- Lean proves the rule for every program and every combination of allowed
  values, with a theorem for each idea; see
  [`GENERALISATION_SOUNDNESS.md`](../formalisation/GENERALISATION_SOUNDNESS.md).
  The C++ gave the same choices as the Lean model's step rules on 12,000 random
  programs, and as the exact function the theorems describe on the 8,129 of them
  that ran for at most 30 steps.
- It was compared with Haskell on 125,536 programs. Every single-cell choice
  that only Haskell allowed came from its output-digit rule. When run, 1,185 of
  those values gave a different result and 3,449 did not. The 3,449 are cells
  whose value really is used but happens not to matter, as in `9 0 5 11`, so
  there is no safe rule to port.
- In 68,250 cells of those programs it allows values Haskell did not.
- It also finds cells that are overwritten before they are read, which the web
  page used to treat as fixed. Haskell already treated those as free.

**Emulator**

- It runs the C++ step through WASM. The old and new steps matched on 81,920
  states covering every opcode, program counter and operand.
- It keeps up to 100,000 steps in memory and shows 500 rows at a time. Every
  step is kept, not just a window, because the cycle display needs the state
  halfway back. Unchanged memory is shared between steps to save space.

**WebGPU**

- One shader remains. The three others, the WASM completion pool, the `search`
  message and `benchmark-search.js` are gone, along with a "Full-space
  benchmark" card whose button was not connected to anything.
- GPU checks for ties, tiny ranges and 32-bit boundaries now run at length 16.
- The C and WASM batch search functions stay, because C tests use them.
  [Proposal 051](051-condense-search-implementations.md) suggests removing them.

**Speed test**

- The CPU test used that `search` message on programs of length 6 to 8. Run in
  Node on an Apple Silicon Mac, it reported 23 million candidates a second,
  about 400 times the 55,000 of a real run. It now runs real length-16 work,
  like the GPU test. Saved results from the old test are ignored.
- In Chromium on the same Mac, the new test reported 19,941 a second for one
  core, and real runs managed 16,922 and 23,365 depending on the prefix. Eight
  cores reached 162,698 and WebGPU 249,514,232.
- At those speeds a range takes WebGPU under five minutes, eight cores about
  five days and one core about 40 days. The limit is half of the 24-hour lease,
  so CPU-only devices are now told they are too slow instead of being given
  work they cannot finish. The same applies when a visitor chooses CPU on a
  device with WebGPU; the plan used to go by the GPU speed. Making real CPU runs faster is separate work.

**Known gap in the tests**

`web/browser/e2e/evaluator.spec.js` has 39 tests without the `@webgpu` tag, and
no Playwright project runs them. In a one-off parallel run with a temporary
config, 26 failed, and the same 26 failed on the code before this work. At least
one, the visual baseline, failed only because of that setup. The rest need
checking separately.

**Shared example files**

- `spec/cases/results.txt` gives the expected result of each example program.
  The C++ and Haskell tests both check every one, and fail if one is missing.

**Haskell**

- 903 lines remain of 8,482, and the library depends only on `vector`.
- `complete.chat` and `performance-optimizations-summary.md` were left in place,
  as this proposal did not cover them.

## Old documents

These describe removed Haskell modules but stay, by decision Q6.

None of these are linked from elsewhere, except where noted:

- `Enhanced-Memory-Usage-Tracking-Proposal.md`
- `Operand-Handling-Proposal.md`
- `PatternAnalysisThoughts.md` (linked only from the next file)
- `TrackedProcessor-Enhancement-Proposal.md`
- `dead-code-elimination-implementation-plan.md`
- `loop-detection-implementation-plan.md`
- `memory-tracking-device-proposal.md` and its "copy", which differ by one
  stray character
- `memory-tracking.old.md`
- `persistent-memoization-implementation-plan.md`
- `search-space-optimization-strategies.md`
- `trackedprocessor-benchmark-implementation-plan.md`

`program-analysis-findings.md` stays, because `TODO.md` refers to it. So do
`Cpp-Implementation-Proposal.md` and `optimal-programs-length-1-to-7.md`, which
other documents cite.

## Checks

- C++ against Haskell: the existing differential test, before and after every
  stage that touches either.
- WASM against the remaining shader: the `@webgpu` tests on a real GPU. GitHub
  does not run these or the other web tests, so they must be run locally.
- Generalizer: `cell-choice-equivalence` runs the claimed variants and checks
  termination and score.
- Speed: compare the C++ core and WASM before and after the C++ switches change.
  The Metal and WebGPU programs are separate code and were not touched.
- All C++, web, Playwright and native tests at every stage.

## Out of scope

- Changing the 4917 rules, scoring or search results.
- Merging the Metal and WebGPU programs. They target different systems.
- Changing the existing Lean proofs. The generalizer's proof is a new module.
- Adding web tests to GitHub. It would make this work safer, but it is a
  separate change.
