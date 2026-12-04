#!/usr/bin/env python3
"""Paired length-search comparison for Metal cursor generalization."""

import json
import statistics
import subprocess
import sys
import time
from pathlib import Path


PARITY_FIELDS = (
    "search_space_count",
    "exhaustive",
    "best_output_characters",
    "winner_count",
    "first_winner",
)


def run(binary: str, length: int, generalized: bool) -> tuple[int, dict]:
    started = time.perf_counter_ns()
    command = [binary, "--length", str(length), "--json"]
    if generalized:
        command.append("--generalize")
    else:
        command.extend(("--winners-jsonl", "/dev/null"))
    completed = subprocess.run(
        command,
        check=True,
        capture_output=True,
        text=True,
    )
    elapsed = time.perf_counter_ns() - started
    return elapsed, json.loads(completed.stdout)


def main() -> int:
    if len(sys.argv) != 6:
        print(
            "usage: metal_generalization_pair.py BASELINE CANDIDATE LENGTH PAIRS OUTPUT.json",
            file=sys.stderr,
        )
        return 2
    baseline, candidate = sys.argv[1:3]
    length = int(sys.argv[3])
    pairs = int(sys.argv[4])
    output_path = Path(sys.argv[5])

    baseline_json = run(baseline, length, False)[1]
    candidate_json = run(candidate, length, True)[1]
    for key in PARITY_FIELDS:
        if baseline_json[key] != candidate_json[key]:
            print(f"parity failed for {key}: {baseline_json[key]!r} != {candidate_json[key]!r}",
                  file=sys.stderr)
            return 1
    for label, result in (("baseline", baseline_json), ("candidate", candidate_json)):
        search_space = int(result["search_space_count"])
        if int(result["candidate_count"]) + int(result["skipped_candidate_count"]) != search_space:
            print(f"{label} candidate accounting does not sum to search space", file=sys.stderr)
            return 1
        classified = sum(int(result[key]) for key in ("halted", "cycled", "errors"))
        if classified != int(result["candidate_count"]):
            print(f"{label} termination totals do not match candidate_count", file=sys.stderr)
            return 1

    captures = []
    for index in range(pairs):
        order = [("baseline", baseline), ("candidate", candidate)]
        if index % 2:
            order.reverse()
        pair = {"pair": index + 1}
        for label, binary in order:
            elapsed_ns, result = run(binary, length, label == "candidate")
            expected = baseline_json if label == "baseline" else candidate_json
            for key in PARITY_FIELDS:
                if result[key] != expected[key]:
                    print(f"{label} output changed for {key}", file=sys.stderr)
                    return 1
            pair[f"{label}_elapsed_ns"] = elapsed_ns
            pair[f"{label}_result"] = result
        captures.append(pair)

    baseline_times = [p["baseline_elapsed_ns"] / 1e9 for p in captures]
    candidate_times = [p["candidate_elapsed_ns"] / 1e9 for p in captures]
    report = {
        "command": f"4917-metal-search --length {length} --json",
        "baseline": baseline,
        "candidate": candidate,
        "pairs": captures,
        "baseline_median_seconds": statistics.median(baseline_times),
        "candidate_median_seconds": statistics.median(candidate_times),
        "elapsed_reduction_percent": (
            100.0 * (1.0 - statistics.median(candidate_times) /
                     statistics.median(baseline_times))
        ),
        "parity_fields": list(PARITY_FIELDS),
        "accounting_fields": {
            key: {
                "baseline": baseline_json[key],
                "candidate": candidate_json[key],
                "same": baseline_json[key] == candidate_json[key],
            }
            for key in ("candidate_count", "skipped_candidate_count", "statically_pruned",
                        "halted", "cycled", "errors")
        },
        "baseline_result": baseline_json,
        "candidate_result": candidate_json,
    }
    output_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: report[k] for k in (
        "baseline_median_seconds", "candidate_median_seconds",
        "elapsed_reduction_percent", "parity_fields")}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
