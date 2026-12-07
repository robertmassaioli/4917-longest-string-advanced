# 022: Add a step-by-step program emulator

**Status:** Proposed
**Created:** 2026-12-07

## Summary

Add a **Program emulator** tab where a visitor can load a 4917 program and
inspect its execution one instruction at a time. The view shows the current
machine state, the instruction that will execute, and a persistent trace of
states and output after each step. Visitors can load the leading public
leaderboard programs; signed-in visitors can also load their personal best
program for each program length. Every loaded example retains its source and
candidate-range provenance.

The emulator is a learning and inspection tool. It evaluates one selected
program; it does not reserve a campaign range, contribute search credit, or
change a recorded result.

## Motivation

The search and leaderboard surface reports scores and winning programs, but a
score does not show how a program obtained it. Step-by-step execution makes
the machine understandable, helps people inspect interesting finds, and gives
contributors a direct way to explore their own and community results.

The repository already has a canonical machine implementation and a proposed
CLI trace format in [002: Step-by-step program execution
trace](002-stepwise-execution-trace.md). The web emulator should share those
semantics instead of creating a second interpreter. The account session
already returns each account's best program per program length, including the
program text and candidate range. The current public contribution snapshot
does not return programs, so public examples require a narrowly scoped
leaderboard winners read model.

## User experience

Add **Program emulator** as a separate top-level site tab. It is available to
guests and signed-in visitors. The initial view contains:

1. A custom program editor/input, available to every visitor, with declared
   length and nibble validation.
2. **Load example** choices for a leading public leaderboard result, plus a
   **My best programs** group for signed-in visitors.
3. A **Recently debugged on this device** picker that can reload the latest
   100 programs run or stepped in this browser.
4. An execution panel with **Step**, **Run**, **Pause**, and **Reset** actions.
5. A current-state view and an append-only execution trace.

Use the debugger direction shown in
[`program-emulator-designs.html`](program-emulator-designs.html): keep the
program, registers, and live memory inspector together, then place the
scrollable instruction trace below them across the full content width. This
keeps the trace easy to follow without squeezing the 16-cell memory view.

When an example is loaded, show its exact provenance next to the program:
program length, output score, source (public leaderboard or personal best),
contributor alias when public, and the candidate range in which it was found.
The currently selected candidate range remains visible while stepping. Do not
expose private account data in public examples or include private user
identity in a public leaderboard response.

Visitors can edit the loaded program. The source label must then change to
**Edited copy** and the original provenance must no longer imply that the
edited bytes are the published winner. Retain the original source separately
only if it is visibly labeled as the loaded source.

### Custom programs and local debug history

Keep custom program entry available in every emulator design, regardless of
sign-in state. Accept 1–16 hexadecimal nibbles (`0`–`F`), entered together or
separated by spaces. Derive the program length from the number of nibbles and
show that count beside the normalized input; do not ask for a separate length.
Normalize lowercase to uppercase and ignore spaces. Reject other characters,
empty input, or more than 16 nibbles with a clear inline message. Pad the
remaining machine memory with zeroes using the canonical evaluator's rules.

When a visitor first steps or runs a program, save it in browser `localStorage`
as a debugged program. Keep the most recently debugged 100 distinct programs,
ordered by most recent execution. Define identity by the normalized nibble
sequence, whose count is also the derived length; if the same program is
debugged again, update its timestamp and move it to the top instead of
creating a duplicate. Loading a history entry restores the program into the
emulator but does not count as a new debug until the visitor steps or runs it.

Store only the compact record needed to reload and identify an entry: schema
version, derived length, normalized nibbles, last-debugged timestamp, and
source/provenance when the program came from a public or personal winner.
Optionally include the last termination status and output-character score as
a small summary. Do not persist full per-step traces or memory snapshots in
localStorage; they can grow with execution length and are regenerated when
the program is run again. Label this list as local to the current browser and
device, not account-synced. Provide controls to remove one saved entry or
clear the local history. Handle unavailable storage, corrupt old records, and
quota errors without preventing custom execution; show a clear message when
history cannot be saved.

### Machine state and trace

Show the initial state before executing any instruction, then one row or
snapshot for every executed instruction. Each trace entry includes:

- one-based step number and instruction address;
- raw opcode and human-readable instruction name, with operand shown
  separately and labeled by role;
- PC, R0, and R1 state for each instruction; for PC movement, show only the
  new value for a one-address advance or a two-address advance, and show both
  old and new values for any other movement;
- color PC movement by modulo-16 distance: white for +1, blue for +2, and
  yellow for a jump (all other distances); hover or keyboard focus on the PC
  value explains whether the counter advanced by one, advanced by two, or
  jumped to a target;
- highlight changed R0/R1 values by color and show unchanged values once in
  muted gray rather than repeating equal before/after values;
- changed memory/event details, or a muted gray `—` when nothing changed;
- cumulative output length in characters; do not repeat the output stream in
  trace rows or snapshots;
- the resulting state: running, halted, cycled, or error.

The memory inspector always shows the 16 raw memory nibbles as individual
addressed cells. A two-cell instruction uses the nibble at PC as its opcode
and the next memory cell (wrapping from cell 15 to cell 0) as its operand.
Highlight both cells while that instruction is selected, and label the
operand's role for that opcode. For example, opcode `9` at address `02` with
operand `B` at address `03` reads address `0B`; the value loaded comes from
memory cell `0B`. The operand cell itself still contains the raw nibble `B`.
Opcode `8` uses its operand as a literal output value; opcodes `9` and `10`
read from the addressed cell into R0 or R1; opcodes `11` and `12` store R0 or
R1 into the addressed cell; opcodes `13`–`15` use the operand as a jump
target. A store can change any cell, including a future opcode or operand, so
the inspector always reflects the current memory image while the trace
retains earlier snapshots. When an earlier row is selected, show the complete
16-cell memory for that historical state; in the list, unchanged memory may
be written compactly, as in the Haskell trace command.

The current snapshot highlights PC and the active instruction address. Users
can select an earlier row to inspect its complete state, and **Step** always
advances from the current execution position. The trace remains stable across
state changes; new steps append entries rather than replacing or rescaling the
stored trace. Provide a clear **Reset** action to start the same program from
its initial state.

**Run** advances repeatedly and yields to the browser between bounded batches
so the page remains responsive. It stops on halt, detected cycle, execution
error, or the configured instruction ceiling. Step-by-step mode uses the same
terminal conditions. A program that does not terminate must never block the
main UI thread or run forever without a visible stop control.

The **Output** tab is the place to inspect the actual emitted value stream.
Keep the trace compact by storing only the cumulative output character count
per snapshot. The Output tab can render the stream on demand, using a
virtualized or otherwise bounded view for long output. Its displayed count
must match the trace and canonical evaluator, including values that render as
two decimal characters. The emulator must not silently use a faster but
semantically different search path.

### Full-execution trace direction

The Version 3B concept in the design gallery takes its trace shape from
`haskell-impl/src/Commands/ProgramExecution.hs`. Start with an initial machine
snapshot, followed by one ordered row for every instruction actually
executed. Each row carries the instruction address, opcode, optional
operand, before/after device state, cumulative output character count, and
halt marker. Show unchanged memory compactly and show the complete 16-cell
memory when a step changes it. The trace ends with a clear halted, cycle,
error, or step-limit status. The visible rows in the gallery are abbreviated
sample data; the implemented emulator retains the complete trace up to its
explicit resource limit.

## Loading notable programs

### Public leaderboard

Provide a short, curated list of leading public winning programs, with a link
to browse the full leaderboard. Each item includes the public alias, program
length, output score, program bytes, and candidate-range provenance. The
program itself must be a validated winner record, not reconstructed from the
maximum-length summary.

The current `/api/leaderboard/contributions` snapshot only contains aggregate
contribution fields and maximum program length. Add a bounded public winners
read model or endpoint that returns the leading validated winner records
needed by the emulator. Keep this payload small and cacheable. Define “leading”
as the currently published top contribution rows, with at most one best
program per contributor and program length, ordered by score descending with
stable tie breaking. The UI should state that these are notable published
examples, not a complete archive of every winner. Use only public aliases
approved for display.

### Personal best programs

For signed-in visitors, use the authenticated account's existing
`bestByProgramLength` records as the initial source. Present one load action
per program length and preserve each record's candidate range and score. If
there are no records, show an empty state. If the session is signed out, hide
the personal group and provide a sign-in link; do not request the data from a
public endpoint. Refresh the personal list after authentication changes and
when the visitor explicitly retries a failed load.

## Proposed architecture

- Add a React route and navigation item for `/emulator`.
- Separate the view from an emulator controller, consistent with the existing
  site architecture. The view renders input, controls, state, and trace; the
  controller owns the execution session, progress, and loaded-example source.
- Run the canonical evaluator in a dedicated worker. Add a trace-capable
  interface that advances exactly one instruction per **Step**, and a bounded
  batch interface for **Run**. Reuse the machine implementation's step logic
  and state representation. Do not run detailed tracing through the aggregate
  candidate-search kernels, whose output does not include a complete state
  after each instruction.
- Use the canonical machine's 16-cell memory, PC, R0, R1, and output count.
  Keep trace snapshots immutable once appended. Apply a documented trace
  limit for very long runs; when reached, pause and explain how to reset or
  continue with a bounded recent-history view. Do not silently discard the
  initial state or the user's selected snapshot.
- Load personal winners from the authenticated session data. Fetch public
  examples from the bounded winner read model. Validate every returned program
  and provenance field before enabling **Load**.
- Keep loaded program bytes and the selected historical snapshot in memory.
  Persisting emulator sessions across reloads is not required for the first
  release.
- Save a versioned local debug-history record when execution first begins.
  Deduplicate by normalized nibbles (which determine the length), refresh recency on
  re-execution, and retain no more than the latest 100 distinct programs.
  Leave full step traces out of browser storage.

## Resource and safety limits

- Derive program lengths from 1 through 16 from the entered nibbles, and
  accept nibbles from 0 through 15; reject malformed input before evaluation.
- Pad the program into the machine's 16-cell initial memory exactly as the
  canonical evaluator does.
- Set a configurable, documented maximum step count for **Run**. Exceeding
  it yields a visible **Step limit reached** state and leaves the trace
  inspectable.
- Bound the number of retained trace snapshots and memory usage. Since each
  snapshot contains 16 memory cells and registers, estimate and enforce the
  cap before appending. If the cap is reached, pause with an explicit message
  rather than silently overwriting earlier history.
- Keep all execution inside a worker and support cancellation on reset or
  route teardown. Do not let a prior worker's late messages mutate a newer
  execution session.
- Treat public aliases and source labels as untrusted text and render them as
  text, not HTML.

## Testing and acceptance criteria

1. A guest can enter a valid program, view its initial state, execute one
   instruction, and see exactly one new complete post-step snapshot.
2. Stepping a known program matches canonical C/WASM results for instruction
   decoding, PC/register updates, memory mutation, cumulative output length,
   the Output tab's emitted stream, and termination.
3. Fixtures cover halt, cycle, jump taken/not taken, self-modifying memory,
   output values 0–9 and 10–15, malformed input, and a run stopped at its step
   ceiling.
4. **Run**, **Pause**, **Step**, and **Reset** work without freezing the UI;
   reset and route teardown cancel stale work and discard no trace data unless
   the user explicitly resets.
5. Earlier snapshots remain inspectable while later snapshots append, and
   memory changes are correctly highlighted.
6. Guests see public examples but no personal best section. Signed-in visitors
   can load their personal bests, and each loaded result shows the right
   candidate-range provenance.
7. Public examples contain validated winner programs, use approved aliases,
   and are bounded in count and response size. The ordinary contribution
   leaderboard continues to work if the examples endpoint is unavailable.
8. Editing a loaded program changes its source label and never presents its
   new execution as the original winner's result.
9. Every visitor can input and execute a custom program without signing in.
10. Beginning a step or run saves the normalized program locally; re-execution
    updates recency; saved programs remain loadable after refresh; and adding
    more than 100 distinct programs retains only the latest 100.
11. Users can remove one saved program or clear history. Corrupt or unavailable
    localStorage does not block execution and produces a clear save-status
    message.
12. The full trace uses readable instruction mnemonics, displays cumulative
    output length at every step, uses muted gray for unchanged R0/R1 and
    memory, and highlights changed values without relying on arrow notation.
13. PC advances are calculated modulo 16: +1 is white, +2 is blue, and all
    other deltas are yellow jumps that show both old and new addresses. Hovering
    or focusing a PC value identifies the movement type.

## Out of scope

- Campaign range allocation, contribution credit, or search execution.
- Editing or deleting server-side winner records.
- Proving a submitted program is globally optimal.
- Comparing multiple programs in lockstep.
- Persistent execution history across browser reloads.
- Full historical archive or unbounded browsing of every published winner.

## Rollout

1. Expose and validate bounded public winner examples and reuse signed-in
   account personal-best records.
2. Add the worker's trace-capable canonical execution interface and tests
   against the C/WASM machine fixtures.
3. Implement the React route, program loader, step/run controls, current-state
   view, and persistent trace.
4. Add browser tests for guest/account data boundaries, loading provenance,
   editing, execution controls, and terminal states.
5. Enable the tab after the public winner read model and exact trace parity are
   available.
