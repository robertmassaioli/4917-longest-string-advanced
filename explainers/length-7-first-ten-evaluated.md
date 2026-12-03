# Length-7 search: first ten evaluated programs

This example follows the default sequential CPU search path:

    4917-cpp search --length 7

It does not use the optional --generalize path. That experimental mode explores
disjoint regions and does not visit programs in numeric ID order.

## How IDs map to programs

For length 7, each search ID is a seven-nibble number. Its digits are the
program cells from left to right, and the least-significant (rightmost) nibble
changes first.

The all-program space has IDs from 0x0000000 through 0xfffffff. Every ID whose
first nibble is zero is skipped as one prefix of 16^6 = 16,777,216 programs.
The loop therefore starts at ID 0x1000000, program [1,0,0,0,0,0,0].

Before executing a program, the search checks whether its initial memory has
any opcode 8 (output), 11, or 12 (store). If none is present, the program
cannot produce output and is statically pruned: the search increments its
statically_pruned counter and advances the ID without running the machine.

## First ten programs that actually run

Each row below is an actual machine evaluation. IDs between these rows are
checked and statically pruned. The counter columns are cumulative immediately
after the listed evaluation.

| Evaluated # | ID | Program cells 0–6 | Machine execution | Output chars | Static prunes | Halted | Best | Winners |
|---:|---:|---|---|---:|---:|---:|---:|---:|
| 1 | 0x1000008 | [1,0,0,0,0,0,8] | pc 0: opcode 1; pc 1: opcode 0 halts | 0 | 8 | 1 | 1 | 0 |
| 2 | 0x100000b | [1,0,0,0,0,0,11] | pc 0: opcode 1; pc 1: opcode 0 halts | 0 | 10 | 2 | 1 | 0 |
| 3 | 0x100000c | [1,0,0,0,0,0,12] | pc 0: opcode 1; pc 1: opcode 0 halts | 0 | 10 | 3 | 1 | 0 |
| 4 | 0x1000018 | [1,0,0,0,0,1,8] | pc 0: opcode 1; pc 1: opcode 0 halts | 0 | 21 | 4 | 1 | 0 |
| 5 | 0x100001b | [1,0,0,0,0,1,11] | pc 0: opcode 1; pc 1: opcode 0 halts | 0 | 23 | 5 | 1 | 0 |
| 6 | 0x100001c | [1,0,0,0,0,1,12] | pc 0: opcode 1; pc 1: opcode 0 halts | 0 | 23 | 6 | 1 | 0 |
| 7 | 0x1000028 | [1,0,0,0,0,2,8] | pc 0: opcode 1; pc 1: opcode 0 halts | 0 | 34 | 7 | 1 | 0 |
| 8 | 0x100002b | [1,0,0,0,0,2,11] | pc 0: opcode 1; pc 1: opcode 0 halts | 0 | 36 | 8 | 1 | 0 |
| 9 | 0x100002c | [1,0,0,0,0,2,12] | pc 0: opcode 1; pc 1: opcode 0 halts | 0 | 36 | 9 | 1 | 0 |
| 10 | 0x1000038 | [1,0,0,0,0,3,8] | pc 0: opcode 1; pc 1: opcode 0 halts | 0 | 47 | 10 | 1 | 0 |

All ten programs halt after two instructions. Opcode 1 leaves r0 unchanged
because both registers start at zero. The output/store opcode that made each
program pass the static check is at cell 6, but execution halts at cell 1
before reaching it. So none emits output or changes memory.

The baseline starts best_output_characters at 1 because [8,0,...] proves a
one-character output is possible. These ten programs score 0, so they do not
change best_output_characters or winner_count. They each increment halted by
one. They do not increment cycled or errors.

The search loop does not maintain a separate candidate_count variable. In the
final report it derives that value as the searched ID range minus the number
of static prunes. After this prefix of 57 IDs, that derived count is 10.

## What the ID increment does

The first eight IDs, 0x1000000 through 0x1000007, contain no 8, 11, or 12.
They each increment statically_pruned. Then 0x1000008 is run.

After that, the rightmost nibble keeps changing first:

- 0x1000009 and 0x100000a are statically pruned; 0x100000b and 0x100000c run.
- IDs 0x100000d through 0x1000017 are statically pruned; 0x1000018 runs.
- The same pattern repeats as cell 5 increases: values 0–3 combined with
  rightmost values 8, 11, or 12 pass the static check.

By the time the tenth program has run, the first 57 IDs beginning at
0x1000000 have been visited: 10 machine evaluations and 47 static prunes.
The leading-zero prefix is accounted for separately as 16,777,216 skipped
programs. In the completed search, skipped_candidate_count includes that
prefix plus every statically pruned program.

## Reproducing the individual runs

For example:

    4917-cpp run --program 1,0,0,0,0,0,8 --json

The result reports termination halted, two steps, no output values, and
output_characters 0. The search uses its aggregate runner, which records the
same halt/output classification while also detecting cycles efficiently.
