#!/usr/bin/env python3
import argparse
import json
import subprocess


def run(binary, length, *options):
    command = [binary, "search", "--length", str(length), "--json", *options]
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
    for length in range(1, 6):
        every_program = run(args.binary, length, "--no-generalize")
        default = run(args.binary, length)
        for key in result_keys:
            assert every_program[key] == default[key], (
                f"length {length}: {key} differs: "
                f"{every_program[key]!r} != {default[key]!r}"
            )
        enumerated_space = 16**length - 16 ** (length - 1)
        assert int(default["generalized_candidates"]) == enumerated_space
        assert int(default["simulated_representatives"]) <= enumerated_space


if __name__ == "__main__":
    main()
