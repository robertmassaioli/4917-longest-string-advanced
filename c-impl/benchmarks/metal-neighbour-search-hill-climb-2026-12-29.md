# Metal neighbour search hill climb, 2026-12-29

Baseline `3902aba`, branch `hill-climb/20261229-metal-neighbour-search`. All candidates live side by side behind
shader macros, so one worktree is enough.

- **Question:** does the search that made WebGPU three times faster also pay off in the native client's Metal search?
- **Target:** at least 2x today's Metal search, by total time. The bar to beat after that is WebGPU, which takes 66.4 s
  for the complete range `ac4dfb4` on the same GPU.
- **Evaluator:** `c-impl/experiments/metal-neighbour-search/evaluate.cpp` on the 32 campaign places from the WebGPU
  campaign, 128 blocks of 2^20 programs each, taking turns with today's search. It uses the client's own interface
  and makes a checkpoint after every step, as the client does. Each run holds the repository's GPU lock.
- **Guardrails:** outcomes, best scores, tie counts and listed winners must match today's search at every place.
  Results are exact after every step, because the client saves them. No job over 250 ms. Queues of 256 MB or less.
- **Confirmation:** 64 freshly drawn places, run once, then the complete ranges `ac4dfb4` and `6daeed6`.
- **Budget:** three rounds of about three candidates; stop after two rounds without a gain. Variants that WebGPU
  already rejected are not tried again.
- **Machine:** Apple M4 Pro, 20 GPU cores, mains power, other apps running.

## Result

**5.9x on 64 fresh places, and faster than WebGPU on all three complete ranges.** The target of 2x is met.
The product version is described in [proposal 056](../../ai-planning/056-neighbour-search-on-metal.md).

| Test | Before | Now | Gain | Results |
|---|---:|---:|---:|---|
| Fresh places, 64, against the client's old step of 262,144 programs | 162M/s | 956M/s | **5.90x** | all match |
| The same places, against the older search at its best step (2^20) | 195M/s | 955M/s | **4.90x** | all match |
| Complete range `ac4dfb4`, older search at 2^20 | 254 s | 40.1 s | **5.1-6.3x** | totals and winner match |
| Complete range `6daeed6` | not run | 92.7 s | | matches the older WebGPU search |
| Complete range `18ae41f`, while the web tests ran | not run | 127 s | | totals and best scores match the new WebGPU search |

- Gains are ratios of total time. The fresh places range from 2.7x to 28.6x, with a median of 8.0x.
- Of WebGPU's winners for `18ae41f`, only lengths 7 to 10 were saved in full. Those lists match too.
- For comparison, WebGPU took 66.4 s, 178.5 s and 219 s for the three complete ranges a day earlier.
- The 254 s is from this session. The same search took 205 s two days earlier, when the Mac was probably less busy.
- `ac4dfb4` was timed through the client's own `benchmark-range` command, which does not save to its database.
- The 5.1x is against that faster time.
- The longest job at the fresh places took 128 ms, and 175 ms in a complete range. The GPU was busy for 99% of a complete range.

## Rounds

Speeds are for the 32 campaign places, 128 blocks each, two passes taking turns. Passes agreed within about 1%.

| Round | Candidate | Speed | Verdict |
|---|---|---:|---|
| 1 | WebGPU's search, with winners reported directly | 1,008M/s | **accepted**; 4.2x to 5.0x today's search |
| 2 | Memory in one 64-bit number | 1,000M/s | rejected |
| 2 | One queue reservation for each SIMD group | 1,065M/s | **accepted** |
| 2 | Totals added up by SIMD group; 256 / 32 / 64 threads a group | 1,073 / 1,075 / 1,090M/s | **64 accepted** |
| 2 | Both of those | 1,160M/s | **accepted** |
| 2 | Both, with 32 blocks at once | 1,117M/s | rejected |
| 2 | Both, regrouping once 8 / 16 of 32 threads are left | 1,212 / 1,211M/s | **8 accepted** |
| 3 | Step limit 32; proof only in the first four waves | 1,187M/s; 1,189M/s | rejected |
| 3 | Finished threads take new programs | 1,364M/s | **accepted** |
| 3 | The same, step limit 256 / 1024 | 1,383 / 1,392M/s | **1024 accepted** |
| 3 | The same, 8 blocks at once | 1,279M/s | rejected |
| 3 | Clean version of the winner | 1,386M/s | product |

## Found on the way

- The client asked the GPU for 262,144 programs at a time. On the campaign places, that alone made today's search
  17% slower than steps of 2^20.
- The first test of an overflowing winner list never overflowed. A scratch build that prints each split showed it, and
  the test now uses a place and a limit that do.

## Not covered

- Only this Mac's GPU.
- The client's database writes and a signed-in run.
- Whether refilling threads would help WebGPU, which needs its optional subgroups feature.

## Reproducing

All variants are at commit `50aea1b`, chosen with shader macros. The tool reads starting IDs, one a line:

    c++ -std=c++17 -O3 -fno-objc-arc -DI4917_METAL_BACKEND_LIBRARY -Iinclude -Isrc \
      experiments/metal-neighbour-search/evaluate.cpp src/metal_search.mm src/metal_neighbour_search.mm \
      src/range_search.cpp src/machine.cpp -framework Foundation -framework Metal -o /tmp/evaluate
    /tmp/evaluate 128 1 262144 < experiments/metal-neighbour-search/fresh-places.txt
