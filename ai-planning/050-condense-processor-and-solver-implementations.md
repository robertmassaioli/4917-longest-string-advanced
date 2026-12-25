# 050: Condense the processor and solver implementations

## Open questions

### Q1. How much of the Haskell implementation should stay?

**Why it matters:** Haskell is the largest cleanup available: about 8,500
lines including tests and benchmarks. A small part of it is also the only
independent executable check on the C++ results.

**Worked example:** someone changes how `LOAD` behaves in `machine.cpp`. WASM,
the CLI and the native app all compile that file, so they agree with each other
and are all wrong. The `haskell-differential` CI job catches it, because
`Processor.hs` was written separately.

**Options:**

- **A — keep only the check:** `Processor.hs`, `oracle/Main.hs` and the
  processor tests. Removes about 7,600 lines and most dependencies.
- **B — also keep `run`, `trace` and `generalize`:** nothing useful is lost,
  but Haskell stays a second product to maintain.
- **C — keep everything:** no work and no risk, but no cleanup.

**Recommendation: A — keep only the check.** The web app and C++ CLI cover the
rest once the two gaps in [Haskell commands](#haskell-commands-and-their-replacements)
are closed. The main cost is that old `stack run` instructions in the
explainers must be updated or marked historical.

### Q2. Should the web generalizer learn Haskell's unused-register rule first?

**Why it matters:** this is the only useful analysis that exists solely in
Haskell. Deleting it first would lose a working reference to test against.

**Worked example:** for program `3 8 1 0`, the web page reports
`3 8 [0–9] 0`, a family of 10. Haskell also sees that the first instruction only
changes a register nobody reads, so it accepts `1`–`7` there: a family of 70.

**Options:**

- **A — port it, then delete the Haskell version:** the C++ evaluator records
  whether each register is consumed, and the web page uses that. Compare the
  two on every short program before deletion.
- **B — drop it:** simpler, but the web page keeps reporting smaller families
  than it could, and the explainers rely on these patterns.

**Recommendation: A — port it first.** It makes the web page strictly more
informative. The cost is a change to the WASM result format. The rule must be
checked by running the variants, not assumed correct because Haskell has it.

### Q3. Should all three unused WebGPU shaders go?

**Why it matters:** four shaders each carry their own copy of the instruction
rules, but the product only runs one.

**Worked example:** a fix to `advance` in `solver-search-wide-tiled.wgsl` must
be repeated in `solver.wgsl` and `solver-search.wgsl` to keep the GPU tests
meaningful, although no visitor ever runs those two.

**Options:**

- **A — keep only `solver-search-wide-tiled.wgsl`:** move the useful test cases
  to length 16 and remove the short-length GPU code.
- **B — also keep `solver-search.wgsl`:** retains the exhaustive GPU check
  for lengths 1–4, but that checks a shader nobody uses.

**Recommendation: A — keep one shader.** Tests should exercise what ships. The
cost is losing GPU support for lengths 1–8 in the benchmark script and tests;
exhaustive short-length checks remain on WASM and C++.

### Q4. Should the web emulator use WASM instead of its own JavaScript rules?

**Why it matters:** proposal [022](022-program-emulator.md) said the emulator
should share the canonical semantics "instead of creating a second
interpreter". The implementation did create one.

**Worked example:** a rule is corrected in C++, but the emulator still shows
the old behaviour, so a visitor stepping through a winner sees a different score
from the leaderboard.

**Options:**

- **A — call C++ through WASM:** export a single-step function and keep the
  JavaScript for display only.
- **B — keep the JavaScript and test it against WASM:** smaller change, but the
  duplicate remains.

**Recommendation: A — use WASM.** It removes a copy instead of guarding it. The
cost is loading the WASM file on the emulator page.

### Q5. Should the experimental C backtracking search stay?

**Why it matters:** `backtracking_search.c` (497 lines) has its own copy of the
rules and is not used by the web app or native app.

**Worked example:** a new contributor sees two C searches and cannot tell which
is current. Proposal [039](039-demand-driven-backtracking-search.md) records
that this one is competitive at length 3 but slower from length 4, and about
four times slower than the ordinary search at length 6 (1.451 s against 0.348 s).

**Options:**

- **A — remove it and keep the write-ups:** proposal 039 and the benchmark
  notes stay, naming the last commit that contains the code.
- **B — keep it as research code:** cheap to resume, but it must be updated
  whenever shared code changes.

**Recommendation: A — remove it,** unless you plan to return to it soon. Later
tuning made it about 6% faster at length 7, which does not change its purpose.
The code remains in git history.

### Q6. What should happen to the old planning documents in the root folder?

**Why it matters:** they describe Haskell modules this proposal removes, and
sit beside the current documentation.

**Worked example:** a reader opens `memory-tracking-device-proposal.md`, its
near-identical "copy" and `memory-tracking.old.md`, and cannot tell which, if
any, applies.

**Options:**

- **A — delete the ones listed under [Old documents](#old-documents).**
- **B — move them to `ai-planning/notes/`:** easier to find, but keeps about
  4,600 lines of outdated text.

**Recommendation: A — delete them.** Git history keeps them. Findings that are
still cited, such as the optimal programs list, stay.

---

**Status:** Proposed  
**Created:** 2026-12-25

## Goal

Have one main implementation of the 4917 rules, plus only the copies that have
a stated reason to exist. Lose no capability that someone would miss, and do
not slow down the search.

## What exists today

| Implementation | Used by | Decision |
| --- | --- | --- |
| C++ `machine.cpp`, 4 instruction switches | CLI, WASM (web and server), native app | **Keep** as the main implementation; reduce the switches |
| Metal `metal_search.mm`, 2 switches | Native app, Metal CLI | **Keep**, both |
| WebGPU `solver-search-wide-tiled.wgsl` | Web runs and speed test | **Keep** |
| WebGPU `solver-search-wide.wgsl` | Nothing loads it | **Remove** |
| WebGPU `solver.wgsl`, `solver-search.wgsl` | Tests and a benchmark script only | **Remove** (Q3) |
| JavaScript `program-emulator.js` | Web emulator | **Replace** with WASM (Q4) |
| C `backtracking_search.c` | Its own command only | **Remove** (Q5) |
| Haskell `Processor.hs` | Differential check in CI | **Keep** |
| Haskell `TrackedProcessor.hs` and everything built on it | Haskell CLI only | **Remove** after Q2 |
| Lean `Machine.lean` | Proofs | **Keep**; the proofs depend on it |

### Why the short-length shaders are not used

- The run API rejects any assignment that is not length 16.
- The speed test uses length 16 whenever it measures WebGPU.
- Length 16 always goes to the tiled shader. `solver.wgsl` serves lengths 1–8
  and single-program evaluation, which only tests request. `solver-search.wgsl`
  serves the `search` message, which the app sends only for CPU tests.

`solver-search-wide.wgsl` is still copied by the build, served by the server and
listed in a server test, and the browser README describes it as current.

### Why Metal keeps two switches

They are not accidental copies. One tracks 64-bit output with overflow
checks; the other uses a compact 32-bit count for bounded batches. Merging them
could slow the GPU loop, so it is out of scope.

## Haskell commands and their replacements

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

## Plan

Each stage is its own commit and leaves every test passing.

1. **Remove what nothing uses.** `solver-search-wide.wgsl` and its build and
   server entries; Haskell's `CachingDemo`, `PatternMatching` and its test, and
   the two demo scripts outside the build; the old documents (Q6).
2. **Reduce WebGPU to one shader** (Q3). Move tie, tiny-range and 32-bit
   boundary tests to length 16 first. Then remove the two shaders,
   `searchRangeGpu`, `tryGpu`, the short-length assigned path, and the WASM
   completion pool if nothing else uses it.
3. **Close the two Haskell gaps.** Add C++ `trace`, lift the emulator limit, and
   port the unused-register rule (Q2).
4. **Move the emulator to WASM** (Q4). Before switching, compare the old and new
   step functions over every opcode and program counter.
5. **Reduce Haskell to the check** (Q1). Update the README, `PROJECT_CONTEXT.md`
   and explainers to use C++ or web equivalents.
6. **Remove the C backtracking search** (Q5).
7. **Reduce the C++ switches.** Keep the packed search loop, which is the fast
   path. Try to have `i4917_step`, `i4917_run_bounded` and `advance_execution`
   share one inlined function. Keep the change only if the search benchmarks do
   not slow down.

Stage 5 must not start until stage 3 is finished.

`spec/cases/` holds three shared example files that no test reads. As part of
stage 1, either make the C++ and Haskell tests read them or remove them.

### Old documents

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
- Generalizer: compare new C++ results with Haskell for every program up to
  length 4, then run the claimed variants and confirm termination and score.
- Speed: compare C++, Metal and WebGPU search rates before and after stages 2
  and 7.
- All C++, web, Playwright and native tests at every stage.

## Out of scope

- Changing the 4917 rules, scoring or search results.
- Merging the Metal and WebGPU programs. They target different systems.
- Changing the Lean proofs.
- Adding web tests to GitHub. It would make this work safer, but it is a
  separate change.
