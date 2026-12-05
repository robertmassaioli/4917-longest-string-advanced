# WebGPU range-search measurements: lengths 7 and 8

Recorded 2026-12-05 on an Apple M4 Pro using Playwright Chromium 159 with
Metal enabled. GPU dispatches contain up to 1,048,576 candidates for these
lengths. Candidates still running after 256 instructions complete through the
resumable WASM machine. Raw results are in
[chromium-webgpu-metal-length7-8-2026-12-05.jsonl](chromium-webgpu-metal-length7-8-2026-12-05.jsonl).

| Length | IDs visited | Elapsed | IDs/s | GPU fallback | Best output | Winners | First best program |
|---:|---:|---:|---:|---:|---:|---:|:---|
| 7 | 251,658,240 | 16.454 s | 15.29 M | 223,668 | 172 | 26 | `[1,8,10,14,4,1,15]` |
| 8 | 4,026,531,840 | 325.208 s | 12.38 M | 3,691,592 | 482 | 102 | `[1,8,10,14,4,2,4,15]` |

The length-7 winner matches the recorded native Metal result. Length 8's best
score, winner count, and first winning program match the recorded local Metal
length-8 result. Accounting differs because the browser path omits the
zero-leading prefix and reports statically pruned IDs separately.

## Why browser length 8 takes longer than local Metal length 9

The browser worker classifies each ID separately. It reads a 16-byte status
record for every ID from a WebGPU readback buffer and serially aggregates the
records in JavaScript; candidates pending at 256 instructions also run through
WASM. It submits a batch, waits for readback, processes the batch, then submits
the next one.

The local Metal implementation uses native Metal buffers and kernels, keeps a
1,048,576-candidate batch prefetched while CPU workers aggregate the prior batch,
and shares results directly through Metal buffer memory. Its newer length-9
path also applies certified repeat-signature cursor generalization; one
recorded run covered 64,424,509,440 IDs through generalized families and
simulated 49,086,321,618 representatives in 52.318 seconds. The browser
implementation currently has no equivalent generalization or parallel host
aggregation.

For a same-length reference, a local Metal length-8 record took 7.81 seconds;
this browser WebGPU run took 325.208 seconds, about 41.6 times longer despite
the browser skipping the zero-leading prefix. Both found score 482, 102
winners, and first winner `[1,8,10,14,4,2,4,15]`. This comparison uses a
previously recorded Metal run, not a simultaneous paired benchmark. The
length-9 result is a different workload, but its optimizations explain how it
can finish faster while covering a larger nominal search space.

These timings show the current browser path is correct and parallel on the
GPU, but its host readback and per-ID aggregation dominate at large lengths.
