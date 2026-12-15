#!/usr/bin/env python3
"""Compare the exact prefix-replay C source natively and as pthread WASM."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shlex
import statistics
import subprocess
import tempfile
import time


ROOT = Path(__file__).resolve().parents[3]
SOURCE = ROOT / "c-impl/experiments/backtracking-parallel/prefix_replay.c"
INCLUDE = ROOT / "c-impl/include"
DEFAULT_WASM = ROOT / "web/local/wasm/prefix-replay-exact.cjs"
THREADS = 5
PARITY_FIELDS = (
    "candidate_count",
    "search_space_count",
    "skipped_candidate_count",
    "statically_pruned",
    "halted",
    "cycled",
    "errors",
    "exhaustive",
    "best_output_characters",
    "winner_count",
    "first_winner",
    "terminal_families",
    "backtracked_regions",
    "decision_points",
    "max_decision_depth",
    "cycle_comparisons",
    "transition_work",
)


def run(command: list[str]) -> tuple[float, dict]:
    started = time.perf_counter()
    completed = subprocess.run(command, check=True, capture_output=True, text=True)
    elapsed = time.perf_counter() - started
    return elapsed, json.loads(completed.stdout)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--length", type=int, default=8, choices=range(1, 10))
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--wasm", type=Path, default=DEFAULT_WASM)
    args = parser.parse_args()
    if args.repeats < 1:
        parser.error("--repeats must be at least 1")
    if not args.wasm.is_file():
        parser.error(f"WASM executable not found: {args.wasm}; build it with npm --prefix web/local run build:wasm")

    compiler = shlex.split(os.environ.get("CC", "clang"))
    node = shlex.split(os.environ.get("NODE", "node"))
    with tempfile.TemporaryDirectory(prefix="4917-prefix-replay-native-") as temp:
        native = Path(temp) / "prefix-replay-native"
        subprocess.run(compiler + ["-O3", "-DNDEBUG", "-pthread", f"-I{INCLUDE}", str(SOURCE), "-o", str(native)], check=True)
        commands = {
            "native-c": [str(native), "--length", str(args.length), "--threads", str(THREADS)],
            "exact-source-wasm-node": node + [str(args.wasm), "--length", str(args.length), "--threads", str(THREADS)],
        }
        timings: dict[str, list[float]] = {key: [] for key in commands}
        expected: dict | None = None
        domain = None
        for repeat in range(args.repeats):
            order = list(commands)
            if repeat % 2:
                order.reverse()
            paired = {}
            for label in order:
                elapsed, result = run(commands[label])
                semantic = {key: result[key] for key in PARITY_FIELDS}
                if expected is None:
                    expected = semantic
                elif semantic != expected:
                    raise SystemExit(f"Semantic parity failed for {label} repeat {repeat + 1}")
                domain = int(result["search_space_count"])
                timings[label].append(elapsed)
                paired[label] = {
                    "wall_seconds": round(elapsed, 3),
                    "equivalent_candidates_per_second": round(domain / elapsed),
                }
            print(json.dumps({"repeat": repeat + 1, "length": args.length,
                              "threads": THREADS, "results": paired}))

        medians = {label: statistics.median(samples) for label, samples in timings.items()}
        print(json.dumps({
            "summary": "exact C source parity confirmed",
            "length": args.length,
            "threads": THREADS,
            "search_space_count": str(domain),
            "native_c_median_seconds": round(medians["native-c"], 3),
            "wasm_node_median_seconds": round(medians["exact-source-wasm-node"], 3),
            "wasm_speed_as_percent_of_native": round(100 * medians["native-c"] /
                                                     medians["exact-source-wasm-node"], 1),
            "wasm_slowdown_ratio": round(medians["exact-source-wasm-node"] /
                                         medians["native-c"], 3),
            "semantic_result": expected,
        }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
