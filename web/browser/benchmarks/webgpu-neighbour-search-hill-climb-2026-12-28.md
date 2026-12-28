# WebGPU neighbour search hill climb, 2026-12-28

Baseline `e469c15`, branch `hill-climb/20261228-webgpu-neighbour-search`. All candidates live side by side in
`web/browser/experiments/neighbour-search`, so one worktree is enough.

- **Question:** does the CPU search's idea, running shared program beginnings once, also pay off on the GPU?
- **Target:** at least 2x the current shader's speed, measured by total time over the campaign places.
- **Evaluator:** `evaluate.mjs`, 32 random places of 2^25 programs each, three repeats, taking turns with the
  current shader. Both sides include reading totals back.
- **Guardrails:** pruned, halted, looping and error counts, and the best score for each length, must match the
  current shader at every place. No unfinished programs. No place more than 5% slower. GPU buffers of 128 MB or less.
- **Confirmation:** the 32 held-out places, then a complete range (`ac4dfb4`) with its winners.
- **Budget:** three rounds of about three candidates; stop after two rounds without a gain.
- **Machine:** Apple M4 Pro, 20 GPU cores, mains power, other apps running.
