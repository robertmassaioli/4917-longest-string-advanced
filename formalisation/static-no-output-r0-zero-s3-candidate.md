# S3 candidate: zero-R0 no-output alphabet

## Exact rule and proof

Accept a candidate exactly when every nibble in its complete 16-cell memory,
after zero padding/truncation, is in

`{0, 4, 6, 7, 10, 11, 13, 14, 15}`.

The reset state supplies `R0 = 0`. This alphabet excludes every instruction
that can modify R0 (`1`, `2`, `3`, `5`, `9`) and excludes `STORE-R1` (`12`) and
`OUTPUT` (`8`). Opcode `11` is the only remaining store; it writes the
invariant value zero. All other included opcodes leave memory unchanged. Thus
R0 stays zero, all memory stays within the alphabet, and no step emits output.

`Formalisation.StaticNoOutputR0Zero` proves `step_s3_invariant` and
`runFuel_s3_noOutput`. The latter covers every natural fuel value, including
zero fuel, a halt, and a loop that exhausts fuel. It assumes only `R0 = 0` and
that every memory cell is S3-allowed; it does not claim termination. The
`initialState_r0_zero` theorem connects the register condition to reset. The
executable predicate `S3AllowedNibbleBool` is proved equivalent to the Prop
predicate for every `Nibble` by `s3AllowedNibbleBool_iff`. A packed 64-bit
bit-plane checker is not included in this proof-only extension.

The module also checks these counterexamples in Lean:

- `incrementR0_changes_zero`: allowing opcode `3` breaks the R0 invariant.
- `nonzeroR0_storeR0_can_create_output`: STORE-R0 can make an OUTPUT opcode
  when R0 is not known to be zero.
- `nonzeroR1_storeR1_can_create_output`: STORE-R1 can make an OUTPUT opcode
  when R1 is not constrained to allowed values.

The latter two are state-level witnesses showing why the invariant values
matter; they do not claim that STORE-R1 alone breaks the reset-state theorem
under the otherwise unchanged S3 alphabet.

## Exact coverage and R7 overlap

For declared length `N`, the `N` source nibbles are independently selected
from 16 possibilities and padding is zero (which is S3-allowed). Therefore S3
accepts exactly `9^N` vectors out of `16^N`. Existing R7 accepts vectors with
no `8`, `11`, or `12`, so its overlap with S3 consists exactly of the `8^N`
S3 vectors without opcode `11`. S3's additional candidates beyond R7 are
`9^N - 8^N`.

| N | S3 accepted | S3 fraction | Overlap with R7 | S3 extra beyond R7 | Extra fraction of full space |
|---:|---:|---:|---:|---:|---:|
| 7 | 4,782,969 / 268,435,456 | 1.781795% | 2,097,152 (0.781250%) | 2,685,817 (1.000545%) | 1.000545% |
| 9 | 387,420,489 / 68,719,476,736 | 0.563771% | 134,217,728 (0.195313%) | 253,202,761 (0.368459%) | 0.368459% |
| 16 | 1,853,020,188,851,841 / 18,446,744,073,709,551,616 | 0.010045% | 281,474,976,710,656 (0.001526%) | 1,571,545,212,141,185 (0.008519%) | 0.008519% |

The overlap and extra values are absolute vector counts; percentages in those
columns use the full `16^N` search space. S3's increment beyond R7 is small,
particularly for the length-9 evaluator, so this candidate is unlikely to
matter unless a shared nibble bit-plane check makes its marginal cost nearly
free. No C++ or Metal implementation or benchmark was attempted.

## Verification

- `zsh -ic 'cd formalisation && lake env lean Formalisation/StaticNoOutputR0Zero.lean'`
- `zsh -ic 'cd formalisation && lake build'`
