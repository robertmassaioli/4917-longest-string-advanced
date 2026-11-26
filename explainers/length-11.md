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
