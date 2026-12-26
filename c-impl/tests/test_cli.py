#!/usr/bin/env python3
"""Command-level contract checks for the 4917 C frontend."""

import argparse
import json
from pathlib import Path
import subprocess

CASES = Path(__file__).resolve().parents[2] / "spec" / "cases"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", required=True)
    binary = parser.parse_args().binary

    def invoke(*arguments):
        return subprocess.run(
            [binary, *arguments], text=True, capture_output=True, check=False
        )

    def succeeds(*arguments):
        result = invoke(*arguments)
        assert result.returncode == 0, (arguments, result.returncode, result.stderr)
        assert not result.stderr, (arguments, result.stderr)
        return result.stdout

    def rejects(*arguments, diagnostic=None, usage_expected=True):
        result = invoke(*arguments)
        assert result.returncode == 2, (arguments, result.returncode, result.stdout)
        assert result.stderr, (arguments, "expected an error diagnostic")
        if usage_expected:
            assert "Usage:" in result.stderr, (arguments, result.stderr)
        if diagnostic:
            assert diagnostic in result.stderr, (arguments, result.stderr)

    assert "SUBCOMMANDS:" in succeeds("--help")
    assert "--max-steps" in succeeds("run", "--help")
    assert "--length" in succeeds("search", "-h")
    assert "--output-characters" in succeeds("step", "--help")

    assert '"termination":"halted"' in succeeds(
        "run", "--program", "0", "--json"
    )
    assert '"termination":"step_limit"' in succeeds(
        "run", "--program", "7", "--max-steps", "0", "--json"
    )
    length_one_search = succeeds("search", "--length", "1", "--json")
    assert '"candidate_count":"3"' in length_one_search
    assert '"search_space_count":"16"' in length_one_search
    assert '"skipped_candidate_count":"13"' in length_one_search
    assert '"statically_pruned":"12"' in length_one_search
    assert '"best_output_characters":"1"' in length_one_search
    assert '"first_winner":[8]' in length_one_search
    assert '"schema":"4917-step-v1"' in succeeds(
        "step", "--memory", "0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0", "--json"
    )
    default_limit = succeeds("run", "--program", "13,0", "--json")
    assert '"steps":"10000"' in default_limit

    # The example programs in spec/cases, which the Haskell tests also run.
    rows = [line.split() for line in (CASES / "results.txt").read_text().splitlines()
            if line.strip() and not line.startswith("#")]
    assert sorted(row[0] for row in rows) == sorted(path.name for path in CASES.glob("*.csv"))
    for name, limit, *expected in rows:
        got = json.loads(succeeds("run", "--program", (CASES / name).read_text().strip(),
                                  "--max-steps", limit, "--json"))
        actual = [got["termination"], got["steps"],
                  ",".join(map(str, got["output_values"])) or "-",
                  ",".join(map(str, got["memory"])),
                  str(got["r0"]), str(got["r1"]), str(got["pc"]), got["output_characters"]]
        assert actual == expected, (name, actual, expected)

    # Without a limit, a trace runs to HALT or the first repeated state. This
    # length-16 program needs more steps than the default limit for `run`.
    long_program = "1,8,15,14,4,2,4,15,0,9,2,5,11,2,14,2"
    long_trace = [json.loads(line) for line in
                  succeeds("trace", "--program", long_program, "--json").splitlines()]
    assert len(long_trace) == 11079, len(long_trace)
    assert long_trace[-1] == {"schema": "4917-trace-end-v1", "termination": "halted",
                              "steps": "11078", "output_characters": "2957"}
    assert "termination: cycle after 1 steps" in succeeds("trace", "--program", "13,0")
    assert "1: [0] INC R0; R0 0->1" in succeeds("trace", "--program", "3,8,1,0")
    assert "termination: step_limit after 2 steps" in succeeds(
        "trace", "--program", "3,8,1,0", "--max-steps", "2")

    rejects()
    rejects("nonsense", diagnostic="unknown command")
    rejects("run", diagnostic="--program")
    rejects("trace", diagnostic="--program")
    rejects("trace", "--program", "0", "--max-steps", "x", diagnostic="invalid")
    rejects("search", diagnostic="--length")
    rejects("step", diagnostic="--memory")
    rejects("run", "--program", diagnostic="--program")
    rejects("run", "--program", "0", "--max-steps", diagnostic="--max-steps")
    rejects("run", "--program", "0", "--unknown")
    rejects("run", "--program", "0", "--length", "1")
    rejects("search", "--length", "1", "--program", "0")
    rejects("step", "--memory", "0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0", "--json", "extra")
    rejects("run", "--program", "0", "--program", "0")
    rejects("run", "--program", "0", "--json", "--json")
    rejects("search", "--length", "1", "--length", "2")
    rejects("search", "--length", "1", "--generalize-cursor")

    rejects("run", "--program", "0", "--max-steps", "", diagnostic="--max-steps")
    rejects("run", "--program", "0", "--max-steps", "-1", diagnostic="invalid")
    rejects("run", "--program", "0", "--max-steps", "1x", diagnostic="invalid")
    rejects(
        "run", "--program", "0", "--max-steps", "18446744073709551616",
        diagnostic="invalid"
    )
    rejects("search", "--length", "1", "--max-steps", "0")
    rejects("search", "--length", "0", diagnostic="length must be from 1 through 16")
    rejects("search", "--length", "17", diagnostic="length must be from 1 through 16")
    rejects("search", "--length", "word", diagnostic="invalid")
    rejects("step", "--memory", "0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0", "--r0", "16", diagnostic="--r0 must be from 0 through 15")
    rejects("step", "--memory", "0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0", "--output-characters", "x", diagnostic="invalid")
    rejects("run", "--program", "0,16", diagnostic="invalid program", usage_expected=False)
    rejects("run", "--program", "0,,1", diagnostic="invalid program", usage_expected=False)
    rejects("step", "--memory", "0", diagnostic="invalid state", usage_expected=False)


if __name__ == "__main__":
    main()
