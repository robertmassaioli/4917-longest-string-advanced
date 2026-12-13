#!/usr/bin/env python3
"""Compare the combined prefix candidate to canonical length 1..8 results."""

import json
import subprocess
import sys


if len(sys.argv) != 2:
    raise SystemExit(f"usage: {sys.argv[0]} /path/to/prefix_r2_combined")

binary = sys.argv[1]
fields = [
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
]

with open(
    "c-impl/experiments/backtracking-parallel/results/adaptive_frontier.json",
    encoding="utf-8",
) as reference_file:
    references = json.load(reference_file)["semantic_parity"]["canonical_results"]

for length in range(1, 9):
    output = subprocess.check_output(
        [binary, "--length", str(length), "--threads", "12"], text=True
    )
    actual = json.loads(output)
    expected = references[str(length)]
    mismatches = {
        field: (actual.get(field), expected.get(field))
        for field in fields
        if actual.get(field) != expected.get(field)
    }
    if mismatches:
        raise SystemExit(f"length {length} differs: {mismatches}")
    print(f"length {length}: canonical fields match")

print("combined prefix replay parity passed for lengths 1–8")
