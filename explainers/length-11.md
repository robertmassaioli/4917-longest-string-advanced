# Length-11 exhaustive search

## Search result

The exhaustive Metal search completed with no errors. The domain contained `16^11 = 17,592,186,044,416` programs; each program occupies addresses 0–10 and the remaining five memory cells start at zero. Certified static pruning skipped some candidates, so the solver evaluated 14,838,372,514,452 programs and reports the search as exhaustive.

| Result | Count |
| --- | ---: |
| Search space | 17,592,186,044,416 |
| Candidates evaluated | 14,838,372,514,452 |
| Candidates skipped | 2,753,813,529,964 |
| Of which statically pruned | 1,654,301,902,188 |
| Halted | 12,758,826,307,993 |
| Cycled | 2,079,546,206,459 |
| Errors | 0 |
| Maximum output length | 1,232 characters |
| Tied winners | 2 |

The halted and cycled counts sum to the number of evaluated programs. Adding skipped programs gives the full `16^11` search space. The search took **18,272.491 seconds** (5 hours, 4 minutes, 32.491 seconds) on the Apple Metal implementation.

## Categories of the tied winners

Both winners belong to one family. They differ only in the order of the first two instructions:

| Candidate ID | Program | Initial instructions |
| ---: | --- | --- |
| 3,776,778,635,565 | `[3,6,15,5,9,8,12,8,9,2,13]` | `INC R0`; `DEC R1` |
| 6,869,155,088,685 | `[6,3,15,5,9,8,12,8,9,2,13]` | `DEC R1`; `INC R0` |

These first two operations commute: one changes only R0, the other changes only R1, and no branch or output occurs between them. Both orders therefore reach the same register state before the shared control-flow code. Replaying both programs confirms identical output sequences.

The common suffix is self-modifying. In the initial layout, the conditional jump at address 2 branches to address 5 when R0 is nonzero. Address 5 prints 12. The two-byte store at address 6 can write R1 into memory cell 8; address 7 then prints the value currently held in cell 8, and execution can interpret the changed cell as an instruction. That changing data and instruction path lets this short program produce a long output before it halts.

## How the winning program runs

The two winners become the same machine state before the shared loop begins:

```text
Program A: 0: INC R0     1: DEC R1     ┐
Program B: 0: DEC R1     1: INC R0     ┴─> PC 2, (R0,R1) = (1,15)
                                           same memory from address 2 onward
```

`INC R0` changes only R0 and `DEC R1` changes only R1. Both are one-byte instructions, so either order leaves the PC at 2 and produces the same registers. There is no branch, output, or memory write between them. From that point forward the two executions are identical, including their later self-modification.

Initially, memory is laid out like this (the last five zeroes are padding):

| Address | Byte(s) | Meaning on the initial path |
|---:|---:|---|
| 0–1 | `3, 6` or `6, 3` | `INC R0`; `DEC R1`, in either order |
| 2–3 | `15, 5` | `JNZ 5` |
| 4–5 | `9, 8` | `LOAD R0, [8]` if the jump falls through; address 5 is also `PRINT` on the jump path |
| 6 | `12` | Operand for the print at 5; also the `STORE R1` opcode when reached at address 6 |
| 7–8 | `8, 9` | `PRINT` the value in cell 8; cell 8 is also an instruction address |
| 9 | `2` | `SUB R0, R1`; also an operand for instructions starting at cell 8 |
| 10–11 | `13, 0` | `JMP 0` |
| 12–15 | `0, 0, 0, 0` | `HALT` padding |

The main loop and the self-modifying exit path are shown below. “Cell 8” is both the second PRINT's data and a live instruction byte, which is the key to the long run.

```mermaid
flowchart TD
    A[Start: R0=0, R1=0, PC=0] --> B[Run INC R0 and DEC R1 in either order]
    B --> C[PC 2: JNZ 5; test R0]
    C -- R0 nonzero --> D[PC 5: PRINT 12]
    D --> E[PC 7: PRINT current memory[8]]
    E --> F[PC 9: SUB R0,R1]
    F --> G[PC 10: JMP 0]
    G --> H[Next pass: INC R0, DEC R1]
    H --> C
    C -- R0 zero --> I[Fall through to PC 4: LOAD R0 from memory[8]]
    I --> J[PC 6: STORE R1 into memory[8]]
    J --> K[PC 8: execute the newly written byte as an opcode]
    K --> L[Dynamic instruction may print, change registers, alter code, or jump]
    L --> M[Resume fetching from the resulting PC in changed memory]
    M --> N{At PC 8, is memory[8] now 0?}
    N -- no --> C
    N -- yes --> O[HALT at PC 8]
```

Pseudocode for the behavior, separating the regular loop from its changing tail:

```text
memory = [3, 6, 15, 5, 9, 8, 12, 8, 9, 2, 13, 0, 0, 0, 0, 0]
R0 = 0
R1 = 0
PC = 0

# These first two instructions commute. After both have run:
# (R0, R1, PC) = (1, 15, 2), regardless of their order.

while execution is in the initial JNZ loop:
    R0 = (R0 + 1) mod 16       # address 0
    R1 = (R1 - 1) mod 16       # address 1

    if R0 != 0:                # JNZ 5 at addresses 2–3
        print(12)              # PRINT at 5, literal at 6
        print(memory[8])        # PRINT at 7; initially this is 9
        R0 = (R0 - R1) mod 16   # SUB at 9
        PC = 0                  # JMP at 10
    else:
        # JNZ falls through. These instructions turn cell 8 from data/code
        # into a changing opcode and begin the self-modifying part.
        R0 = memory[8]          # LOAD R0,[8] at 4–5
        memory[8] = R1          # STORE R1,[8] at 6–7
        execute memory[8]        # fetch the just-written opcode at PC 8
        # That opcode can use cell 9 and can change registers, memory, or PC.
        # The changed program continues; eventually a STORE writes 0 to cell 8,
        # so the next fetch at PC 8 executes HALT.
```

The regular loop is productive because every nonzero branch emits two values, usually `12` and the current value of cell 8, then combines the two modulo-16 registers before returning to address 0. It does not simply count down: arithmetic wraps around, and the branch checks R0 after the two updates. Whenever execution takes the fall-through path, it reads the current cell-8 value into R0 and then replaces that same cell with R1. The replacement becomes executable code, so the tail can change the later control flow and the value printed at address 7. Eventually cell 8 is overwritten with zero; fetching that byte halts the machine. This repeated output plus the changing code accounts for the 782 printed values and the eventual halt.

The pseudocode's first `while` describes the initial loop pattern; after self-modification begins, the actual machine continues by fetching and decoding the current memory byte at each PC. The diagram compresses those changing instruction paths into the “dynamic instruction” node rather than implying that every later pass follows the original `JNZ 5` path.

Both programs halt after **3,051 instructions**, print **782 values**, and produce **1,232 decimal characters**. Their final registers and PC are `(R0,R1,PC) = (1,0,9)`.

| Printed value | Occurrences | Characters contributed |
| ---: | ---: | ---: |
| 1 | 55 | 55 |
| 2 | 54 | 54 |
| 3 | 36 | 36 |
| 4 | 46 | 46 |
| 5 | 18 | 18 |
| 6 | 21 | 21 |
| 7 | 50 | 50 |
| 8 | 22 | 22 |
| 9 | 30 | 30 |
| 10 | 53 | 106 |
| 12 | 390 | 780 |
| 13 | 3 | 6 |
| 15 | 4 | 8 |
| **Total** | **782** | **1,232** |

The two tied programs are saved in [`metal-search-length-11-final-winners-2026-11-26.jsonl`](../c-impl/benchmarks/results/metal-search-length-11-final-winners-2026-11-26.jsonl). The full 1,004-row provisional candidate log is [`metal-search-length-11-winners-2026-11-26.jsonl`](../c-impl/benchmarks/results/metal-search-length-11-winners-2026-11-26.jsonl); it includes earlier, lower-scoring candidates, so filter by the final score of 1,232 to recover the tied winners.

## Reproduction

The exhaustive run used the Metal search with the standard 256-instruction GPU budget and mandatory candidate logging:

```sh
cd c-impl
./build/make-release/4917-metal-search \
  --length 11 --gpu-step-limit 256 \
  --winners-jsonl ./benchmarks/results/metal-search-length-11-winners-2026-11-26.jsonl \
  --json
```

Candidates not decided within the GPU step budget were classified by the exact CPU fallback; the budget does not cap execution or alter search results. Both tied programs were then replayed with `4917-cpp run --json` and halted with the same 782-value output sequence and 1,232-character score.
