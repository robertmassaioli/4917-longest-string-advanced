# 025: Add a browser tab for program generalization

## Summary

Add a **Generalize** tab to the volunteer search site. A visitor enters a
candidate program or ID, selects its declared length, and runs it through the
same canonical C++ evaluator used by search. The frontend displays the
representative's execution result, which memory cells were accessed, full
wildcards for untouched declared cells, and score-preserving digit-width
ranges for cells used only as `OUTPUT` values.

This is an interactive analysis tool. Its output describes the candidate and
the trace the evaluator observed. It does not change campaign allocation,
server-side range screening, winner accounting, or search progress. A pattern
shown in the tab is not a certificate accepted by the coordinator.

Five proposed tab designs are available in the companion
[design gallery](025-browser-generalization-tab-designs.html). The recommended
starting point is **Trace-first inspector**: keep the candidate, 16-cell
memory, observed accesses, and generalized pattern visible together, while
making the representative outcome and family size easy to scan.

## Motivation

The app already has a program emulator and a canonical WASM evaluator, but it
does not explain which parts of a program a run depends on. The C++ search
implementation already uses conservative memory-access tracking to identify
cells that can vary without changing the representative's execution. Exposing
that same information in the browser makes generalization useful for
exploration without creating a second VM implementation.

The tab should help people answer:

- What did this candidate do, and how did it terminate?
- Which memory cells did the evaluator fetch, read, or write?
- Which declared cells were untouched and can be represented as `*`?
- Which cells are used only as output values and can vary without changing
  the score?
- How many declared programs are represented by this pattern?
- What evidence supports the pattern, and what does it not establish?

## Proposed experience

Add `/generalize` to the React Router and the main navigation. Keep it separate
from **Program emulator**: the emulator is for step-by-step machine state,
while Generalize focuses on the relationship between a representative and a
family of programs.

The input accepts either:

1. A decimal candidate ID and a declared length from 1 through 16; or
2. A comma-separated or compact hexadecimal nibble sequence, with an explicit
   declared length when trailing zeroes make the length ambiguous.

Normalize input using the repository's candidate codec. Show all 16 memory
cells. Cells beyond the declared length are labelled **zero padding** and are
not variables in the family. The first declared nibble remains constrained by
the candidate-length rules.

On **Generalize**, run one representative in a dedicated Web Worker using a
new WASM export that returns the canonical outcome, its conservative 16-bit
access mask, and a mask of cells used exclusively as `OUTPUT` values. Reuse
the machine implementation in
[`c-impl/src/machine.cpp`](../c-impl/src/machine.cpp); do not duplicate opcode
semantics in JavaScript. The WASM ABI must return a versioned, bounds-checked
result with the termination kind, output score, step count, final registers
and program counter, access mask, and output-only mask. A successful ABI return
is a complete evaluation; invalid input is rejected, and the UI terminates an
analysis worker after 20 seconds as **Unknown**. Cancellation and timeout must
not publish a partial trace as a completed generalization.

The core algorithm is:

1. Decode and validate the candidate with the shared candidate-ID rules.
2. Run the canonical evaluator while collecting every memory cell whose
   contents can affect execution: instruction fetches, operands, indirect
   reads, write targets, and all accesses through a confirmed cycle.
3. If execution ends in an evaluator error, trace collection is incomplete, a
   safety bound is reached, or access tracking falls back conservatively,
   return **Not generalized** and show the reason.
4. Emit `*` for each untouched declared cell. For a halted representative,
   emit `[0–9]` or `[A–F]` for cells used only as `OUTPUT` values, according to
   the representative value's decimal digit width. These alternatives keep
   the output-character score and control flow while allowing the displayed
   text to change. Keep every other accessed cell fixed.
5. Count the family as the product of each cell's domain size: 16 for `*`, 10
   for `[0–9]`, 6 for `[A–F]`, and 1 for a fixed cell. Apply the declared
   candidate length and padding rules. Do not call this count a contiguous
   candidate-ID interval unless the variable cells form an eligible suffix.
6. Re-run a small, deterministic set of displayed variants through the same
   WASM evaluator as an explanatory spot check. Label these as examples, not
   as the correctness basis; the access-tracking argument is the basis.

For a complete execution, cells absent from the conservative access mask do
not influence its observed path. Output-only ranges preserve the number of
output characters, but can change output text. The UI may explain these two
claims separately. It must not imply that the pattern proves a campaign
optimum, replaces server validation, or authorizes discarding a range. Access
tracking that cannot establish a conservative footprint must yield no
wildcard or range claim.

## Result presentation

The result view should show:

- The exact representative and declared length.
- Termination: halted, cycle, error, cancelled, or unknown.
- Output score and step count when available.
- A 16-cell memory view with distinct styles for accessed, score-range,
  wildcard, and zero-padded cells.
- A copyable pattern, such as `8 8 D 1 E 5 2 6 F * * * * * * *`.
- Wildcard and score-range counts plus represented family size using exact
  decimal arithmetic.
- A short access summary and the variant spot checks, if run.
- A persistent explanation that representative generalization is not a
  campaign-coverage or optimality certificate.

No candidate variants are submitted to the server, persisted as campaign
results, or counted in Contribution Credit. Keep input and results local to
the browser unless the user explicitly copies or downloads them.

## Implementation design

### Shared evaluator boundary

Add a narrow C ABI for one candidate evaluation with access tracking. Preserve
the existing scalar outcome contract and define an explicit ABI version and
fixed-width output structure. Include an `OUTPUT`-operand-only mask: a cell is
eligible for a digit-width range only if it was never used as an instruction,
control-flow/data operand, indirect address, write target, or other memory
location. Avoid returning native pointers, C++ types, or platform-sized
integers across WASM. On uncertain overflow or fallback paths, mark the access
mask fully used and clear the output-only mask.

Compile the new export into the existing browser WASM artifact and bind it
through a dedicated worker module. Keep large output and trace data off the
main UI thread. Reuse the current canonical result codec where compatible;
generalization results are local analysis records, not unit-result wire
objects.

### Frontend modules

- `generalization-input.js`: parse program/ID input and preserve explicit
  declared length.
- `generalization.worker.js`: initialize WASM, run one traced candidate and
  deterministic spot checks, and enforce the worker's bounded lifecycle.
- `generalization-pattern.js`: convert the access and output-only masks plus
  declared length to fixed, score-range, wildcard, or padding cells; calculate
  the exact represented count; and prepare deterministic example variants.
- `GeneralizationPageView`: input, execution status, pattern visualization,
  evidence summary, and copy/download controls.
- Route/controller state: loading, ready, invalid input, running, cancelled,
  unknown/incomplete, and error states; do not store large traces in
  `localStorage`.

The page should work for signed-in and guest visitors. It must not request a
guest session, create a run, reserve a candidate range, or require an account.

## Five design directions

The companion HTML presents five distinct concepts:

1. **Trace-first inspector** — memory board plus outcome and access ledger.
2. **Pattern builder** — fixed/wildcard slots and family-size summary.
3. **Proof narrative** — a guided explanation of the observed-access claim and
   its limits.
4. **Family explorer** — representative plus generated variants, visibly
   identified as examples rather than exhaustive verification.
5. **Side-by-side comparison** — compare two representatives' outcomes,
   access masks, and generalized patterns.

Use design 1 as the initial implementation basis, borrowing the clear safety
explanation from design 3. Keep the other designs as alternatives until a
product review chooses a different direction.

## Implementation sequence

1. Define and document the versioned C ABI for traced candidate evaluation.
2. Export it from WASM and build a worker wrapper with cancellation and
   explicit incomplete/unknown outcomes.
3. Implement pure input normalization, pattern generation, and exact family
   counting using the shared candidate codec.
4. Add the `/generalize` route, navigation entry, responsive view, loading and
   error states, and accessible memory-cell legend.
5. Add deterministic spot-check variants and copy/download formatting; keep
   the distinction between examples and the access-based argument explicit.
6. Verify against the native evaluator and existing generalized-search
   behavior for representative halted, cyclic, self-modifying, indirect
   access, overflow, invalid, and cancelled programs.
7. Check that the tab creates no run, calls no lease or receipt endpoints, and
   never contributes to server campaign coverage or credits.

## Acceptance criteria

- The tab is reachable as **Generalize** in the main navigation and at
  `/generalize`.
- A valid candidate can be evaluated by the canonical browser WASM evaluator
  with its access mask returned from the same C++ machine semantics.
- The pattern uses `*` only for untouched declared cells, uses `[0–9]` or
  `[A–F]` only for output-only cells, keeps padding fixed at zero, and counts
  the product exactly.
- An unknown, incomplete, cancelled, errored, or conservative-fallback trace
  never produces an unsupported generalized family claim.
- For known fixtures, the displayed representative outcome matches the native
  evaluator and the access mask matches the generalized-search primitive.
- The page is usable on narrow screens, keyboard accessible, and understandable
  without relying on color alone.
- Guest and signed-in sessions can use it without creating server-side search
  state or requiring login.
- No result from this tab changes a campaign cursor, lease, receipt, winner,
  coverage row, or contribution total.

## Out of scope

- Using browser-generated patterns to prune server allocations.
- Certifying all programs in a seven-prefix/nine-suffix candidate range.
- Replacing native replay, trusted verification, or the accepted omitted-winner
  assurance policy.
- Generalizing a set of multiple representatives into a merged pattern.
- Exhaustively evaluating every member of a large wildcard family.

Those require separate soundness and coverage work. The tab is an inspectable
frontend analysis feature, not the allocator generalizer recommended as the
next server-side implementation step.
