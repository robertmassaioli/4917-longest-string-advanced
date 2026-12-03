#!/usr/bin/env python3
import argparse
import json
import subprocess


def run(binary, length, mode):
    command = [binary, "search", "--length", str(length), "--json"]
    if mode == "regions":
        command.append("--generalize")
    elif mode == "cursor":
        command.append("--generalize-cursor")
    elif mode == "break-even":
        command.append("--cursor-trigger-break-even")
    return json.loads(subprocess.check_output(command, text=True))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", required=True)
    args = parser.parse_args()
    result_keys = (
        "schema",
        "length",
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
    )
    for length in range(1, 5):
        baseline = run(args.binary, length, "baseline")
        enumerated_space = 16**length - 16 ** (length - 1)
        for mode in ("regions", "cursor", "break-even"):
            generalized = run(args.binary, length, mode)
            for key in result_keys:
                assert baseline[key] == generalized[key], (
                    f"length {length} ({mode}): {key} differs: "
                    f"{baseline[key]!r} != {generalized[key]!r}"
                )
            assert int(generalized["generalized_candidates"]) == enumerated_space
            assert int(generalized["simulated_representatives"]) <= enumerated_space


if __name__ == "__main__":
    main()
