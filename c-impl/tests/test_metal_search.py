#!/usr/bin/env python3
"""Differentially check Metal exhaustive results against the exact CPU solver."""

import argparse
import json
import subprocess
import tempfile


def run(binary, args):
    return json.loads(subprocess.check_output([binary, *args, "--json"], text=True))


def scheduled_slot(lane, count):
    return (lane % 16) * (count // 16) + lane // 16


def original_lane(slot, count):
    columns = count // 16
    return (slot % columns) * 16 + slot // columns


def program_for_id(candidate_id, length):
    return [(candidate_id >> (4 * shift)) & 15 for shift in reversed(range(length))]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--metal", required=True)
    parser.add_argument("--cpu", required=True)
    args = parser.parse_args()
    compared = (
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
    for length in (1, 2, 3):
        expected = run(args.cpu, ["search", "--length", str(length), "--no-generalize"])
        for limit in (1, 2, 4096):
            actual = run(
                args.metal,
                ["--length", str(length), "--gpu-step-limit", str(limit)],
            )
            for key in compared:
                assert actual[key] == expected[key], (
                    f"length {length}, GPU budget {limit}, field {key}: "
                    f"Metal={actual[key]!r}, CPU={expected[key]!r}"
                )
            baseline = run(
                args.metal,
                ["--length", str(length), "--gpu-step-limit", str(limit), "--no-generalize"],
            )
            for key in compared:
                assert actual[key] == baseline[key], (
                    f"length {length}, GPU budget {limit}, field {key}: "
                    f"generalized Metal={actual[key]!r}, regular Metal={baseline[key]!r}"
                )
            assert int(actual["candidate_count"]) + int(actual["skipped_candidate_count"]) == int(
                actual["search_space_count"]
            )
            assert int(actual["gpu_halted"]) + int(actual.get("gpu_cycled", 0)) + int(actual["cpu_exact_fallback"]) == int(
                actual["candidate_count"]
            )
            if limit == 1:
                assert int(actual["cpu_exact_fallback"]) > 0
    # The square 16x16 tile is Lean-checked in LaneSchedule.lean. Check the
    # same map over real Metal batch sizes: every ID lands in one original
    # slot, and the inverse recovers every scheduled lane.
    for count in (256, 3840, 1 << 20):
        assert count % 256 == 0
        slots = [scheduled_slot(lane, count) for lane in range(count)]
        assert sorted(slots) == list(range(count)), f"slot permutation failed for count {count}"
        assert all(original_lane(slot, count) == lane for lane, slot in enumerate(slots))

    # Differentially check each ID in one 16-ID class sweep, including both
    # paths through the GPU command and exact CPU runner.
    for candidate_id in range(256, 272):
        program = program_for_id(candidate_id, 3)
        csv = ",".join(map(str, program))
        cpu = run(args.cpu, ["run", "--program", csv])
        metal = run(args.metal, ["--program", csv, "--gpu-step-limit", "4096"])
        for key in ("termination", "steps", "output_characters"):
            assert metal[key] == cpu[key], (
                f"candidate ID {candidate_id}, field {key}: "
                f"Metal={metal[key]!r}, CPU={cpu[key]!r}"
            )
    # The compact result encoding reserves two low bits for status and only
    # uses uint output below 2^29 steps. Check both sides of that cutoff.
    expected = run(args.cpu, ["search", "--length", "1", "--no-generalize"])
    for limit in ((1 << 29) - 1, 1 << 29):
        actual = run(args.metal, ["--length", "1", "--gpu-step-limit", str(limit)])
        for key in compared:
            assert actual[key] == expected[key], (
                f"length 1, GPU budget {limit}, field {key}: "
                f"Metal={actual[key]!r}, CPU={expected[key]!r}"
            )
    # Winner capture keeps original candidate IDs after the GPU scatters each
    # result into its exact batch slot. Validate every captured record by ID.
    with tempfile.TemporaryDirectory() as directory:
        path = f"{directory}/winners.jsonl"
        captured = run(
            args.metal,
            ["--length", "4", "--gpu-step-limit", "4096", "--no-generalize",
             "--winners-jsonl", path],
        )
        records = [json.loads(line) for line in open(path, encoding="utf-8")]
        ids = [int(record["candidate_id"]) for record in records]
        assert len(ids) == len(set(ids)), "winner capture duplicated candidate IDs"
        assert records, "length-4 winner capture unexpectedly empty"
        for record in records:
            csv = ",".join(map(str, program_for_id(int(record["candidate_id"]), 4)))
            exact = run(args.cpu, ["run", "--program", csv])
            assert exact["termination"] == "halted"
            assert exact["output_characters"] == record["output_characters"]
        expected = run(args.cpu, ["search", "--length", "4", "--no-generalize"])
        for key in compared:
            assert captured[key] == expected[key], f"length 4 field {key} differs"
    wrapped_print = run(
        args.metal,
        ["--program", "13,15,0,0,0,0,0,0,0,0,0,0,0,0,0,8", "--gpu-step-limit", "16"],
    )
    assert wrapped_print == {
        "schema": "4917-metal-run-v1",
        "termination": "halted",
        "steps": "4",
        "output_characters": "2",
    }
    self_modifying = run(args.metal, ["--program", "11,4,13,4,8,15,0", "--gpu-step-limit", "16"])
    assert self_modifying["termination"] == "halted" and self_modifying["output_characters"] == "0"
    cycle = run(args.metal, ["--program", "13,0", "--gpu-step-limit", "1"])
    assert cycle["termination"] == "cycle"
    print("Metal search matches exact CPU results for lengths 1–3 at GPU budgets 1, 2, and 4096.")


if __name__ == "__main__":
    main()
