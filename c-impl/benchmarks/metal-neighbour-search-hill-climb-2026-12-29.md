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
