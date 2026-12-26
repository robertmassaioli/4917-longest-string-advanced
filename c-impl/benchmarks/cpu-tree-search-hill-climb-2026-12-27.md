# CPU tree search hill climb, 2026-12-27

- **Target:** at least 2x the baseline prototype's score on the fixed evaluator (so at least 5.1x today's search).
- **Evaluator:** `c-impl/experiments/tree-search/run.sh` at commit `6ac045f` (since replaced by `c-impl/benchmarks/range_search_check.cpp`), which runs 64 random blocks of 2^24 programs (seed 777) with today's search and the candidate, one after the other in the same thread. Score is total time today divided by total time for the candidate.
- **Confirmation:** other seeds and larger blocks (2^28 programs), chosen before seeing the results.
- **Guardrails:** halted, cycled and pruned totals, output sum, and best score, count and ID digest for every winner length must match today's search on every block.
- **Budget:** 3 rounds, about 3 candidates each; stop after 2 rounds without a gain.
- **Machine:** Apple M4 Pro on mains power, 8 threads, Apple clang 21, `-O3 -flto`.
- **Scope:** the campaign was an experiment only. Proposal 052 then moved the winner into the product.

## Result

The best version scores **4.06x** today's search on the campaign test, against 2.56x for the prototype it started from (1.59x better). The target of 2x over the prototype was **not met**. Every total and winner list matched on every block, for all accepted versions.

| Round | Candidate | Score | Verdict |
|---|---|---:|---|
| - | Baseline: decide cells when read, plus a never-halts proof | 2.55-2.56x | start |
| 1 | Reuse proofs between programs | 2.41-2.42x | rejected: saves about 1% of steps, costs more |
| 1 | Remember loops by the cells they read | 1.98x | rejected: loops rarely share all their cells |
| 1 | Jump by straight-line blocks | 3.30-3.31x | **accepted** |
| 2 | Keep built blocks between programs | 3.08x (3.27x tuned) | rejected: checking each visit costs more than rebuilding |
| 2 | Share the proof between children of a fork | 3.36x | superseded: small gain, merged in round 3 |
| 2 | Two versions per block, exact repeat detection | 3.74x | **accepted**; without the exact detection it scored 3.22x |
| 3 | Block versions plus fork-level proofs | 4.06x | **accepted** |
| 3 | Fold known jumps and no-op stores | 3.77x; 4.09x on the winner | rejected: under 1%, and two bugs while writing it |
| 3 | Ignore state that cannot affect the future | 3.41x; 3.80x run very late | rejected: no gain at any setting tried |

Settings (when to switch to blocks, versions per block, when to run the proof) were tuned on the campaign test. Repeat runs of the same build differed by under 1%, except the last liveness runs, when the machine was busier.

## Confirmation

| Test | Prototype | Winner | Mismatches (winner) |
|---|---:|---:|---:|
| 64 blocks of 2^24, new seed 20261227 | 3.05x | 4.82x | 0 |
| 1,000 blocks of 2^20, seed 31337 | not run | 3.98x | 0 |
| 24 blocks of 2^28, seed 4917 (6.4 billion programs) | 2.13x | 3.22x | 0 |
| WASM in Node, one thread, 160 blocks of 2^20 | 2.82x | 3.56x | 0 |

On 2^20 blocks the worst single block was 0.82x natively and 0.97x in WASM. On larger blocks the worst was 1.36x.

The WASM test needs `node --no-liftoff`. The evaluator runs today's search inside one long call, which V8 otherwise leaves in its slower first-stage compiler, and that made an earlier run read 9.4x. The product calls it in small batches and is not affected.

## How it works

1. Cells start undecided. When one is first read, the search forks into 16.
2. At a fork, one walk over the reachable code proves which children can never halt.
3. Other programs run block by block. A block is the code up to the next conditional jump or store, reduced to one register update.
4. While memory is unchanged, a bit per address and register pair catches the first repeat. When memory changes, a 64-entry table catches most repeats, with Brent's method behind it.

## Still to do before any product use

- Saved progress: the search does not visit programs in ID order, so it needs fixed-size chunks finished in order, and winner IDs sorted.
- A test in Chromium and other browsers, and on slower computers.
- A written argument, ideally a Lean proof, for the never-halts rule and for families of undecided cells. So far they are only tested.

## Where the time goes now

About 84% is in running (47%), choosing (16%) and rebuilding (20%) blocks for programs the proof cannot settle. A further large gain probably needs those programs to share work, or a much cheaper way to run several at once.
