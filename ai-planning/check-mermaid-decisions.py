#!/usr/bin/env python3
"""Check Mermaid diagrams in a Markdown proposal.

Every flowchart node with multiple outgoing edges must be a question, and each
outgoing edge must have a unique, non-empty answer label. Use --render to ask
Mermaid CLI to parse and render every Mermaid block as an additional syntax
check. For example:

    python3 ai-planning/check-mermaid-decisions.py ai-planning/029-candidate-range-validation-state-machine.md --render
"""

from __future__ import annotations

import argparse
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path


FENCE_RE = re.compile(r"(?ms)^```mermaid\s*\n(.*?)^```\s*$")
NODE_RE = re.compile(
    r"\b(?P<id>[A-Za-z_][A-Za-z0-9_]*)\s*"
    r"(?P<open>\[\[|\(\(|\{\{|\[|\(|\{)"
    r"(?P<label>.*?)"
    r"(?P<close>\]\]|\)\)|\}\}|\]|\)|\})",
    re.DOTALL,
)
EDGE_LABELLED_DASH_RE = re.compile(
    r"(?P<src>[A-Za-z_][A-Za-z0-9_]*)\s*--\s*(?P<label>.*?)\s*-->\s*"
    r"(?P<dst>[A-Za-z_][A-Za-z0-9_]*)"
)
EDGE_LABELLED_PIPE_RE = re.compile(
    r"(?P<src>[A-Za-z_][A-Za-z0-9_]*)\s*(?:-->|==>|-\.->)\s*"
    r"\|(?P<label>[^|]*)\|\s*(?P<dst>[A-Za-z_][A-Za-z0-9_]*)"
)
EDGE_UNLABELLED_RE = re.compile(
    r"(?P<src>[A-Za-z_][A-Za-z0-9_]*)\s*(?:-->|==>|-\.->)\s*"
    r"(?P<dst>[A-Za-z_][A-Za-z0-9_]*)"
)


@dataclass(frozen=True)
class Edge:
    source: str
    target: str
    label: str | None
    line: int


@dataclass(frozen=True)
class Diagram:
    index: int
    start_line: int
    source: str


def extract_diagrams(markdown: str) -> list[Diagram]:
    diagrams = []
    for index, match in enumerate(FENCE_RE.finditer(markdown), start=1):
        line = markdown.count("\n", 0, match.start()) + 1
        diagrams.append(Diagram(index, line, match.group(1)))
    return diagrams


def is_flowchart(source: str) -> bool:
    first_line = next((line.strip() for line in source.splitlines() if line.strip()), "")
    return bool(re.match(r"^(?:flowchart|graph)\s+(?:TB|TD|BT|RL|LR)\b", first_line))


def parse_edges(source: str, start_line: int) -> tuple[list[Edge], dict[str, str]]:
    labels: dict[str, str] = {}
    for match in NODE_RE.finditer(source):
        labels[match.group("id")] = match.group("label").strip()

    edges: list[Edge] = []
    for offset, line in enumerate(source.splitlines()):
        # Match one edge per Mermaid source line, preferring explicit labels.
        match = EDGE_LABELLED_DASH_RE.search(line)
        if match:
            edges.append(Edge(match.group("src"), match.group("dst"), match.group("label").strip(), start_line + offset))
            continue
        match = EDGE_LABELLED_PIPE_RE.search(line)
        if match:
            edges.append(Edge(match.group("src"), match.group("dst"), match.group("label").strip(), start_line + offset))
            continue
        match = EDGE_UNLABELLED_RE.search(line)
        if match:
            edges.append(Edge(match.group("src"), match.group("dst"), None, start_line + offset))
    return edges, labels


def clean_label(label: str) -> str:
    label = re.sub(r"<[^>]*>", " ", label)
    label = re.sub(r"\s+", " ", label)
    return label.strip().strip("\"'")


def check_flowchart(diagram: Diagram) -> list[str]:
    edges, node_labels = parse_edges(diagram.source, diagram.start_line + 1)
    outgoing: dict[str, list[Edge]] = {}
    for edge in edges:
        outgoing.setdefault(edge.source, []).append(edge)

    errors: list[str] = []
    for node_id, branches in outgoing.items():
        if len(branches) < 2:
            continue

        source_label = clean_label(node_labels.get(node_id, ""))
        location = f"line {branches[0].line} (node {node_id})"
        if not source_label.endswith("?"):
            errors.append(
                f"{location}: node has {len(branches)} outgoing branches but is not phrased as a question"
                + (f" ({source_label!r})" if source_label else " (node label not found)")
            )

        answers: dict[str, Edge] = {}
        for edge in branches:
            if not edge.label:
                errors.append(f"line {edge.line} (node {node_id}): outgoing branch to {edge.target} has no answer label")
                continue
            answer_key = clean_label(edge.label).casefold()
            if answer_key in answers:
                errors.append(
                    f"line {edge.line} (node {node_id}): answer label {edge.label!r} duplicates "
                    f"the branch at line {answers[answer_key].line}"
                )
            else:
                answers[answer_key] = edge
    return errors


def render_check(diagrams: list[Diagram]) -> list[str]:
    renderer = shutil.which("mmdc")
    prefix = [renderer] if renderer else ["npx", "--yes", "@mermaid-js/mermaid-cli"]
    if not renderer and not shutil.which("npx"):
        return ["--render requires Mermaid CLI (mmdc) or npx on PATH"]

    errors: list[str] = []
    with tempfile.TemporaryDirectory(prefix="mermaid-proposal-check-") as temp_dir:
        temp = Path(temp_dir)
        for diagram in diagrams:
            input_path = temp / f"diagram-{diagram.index}.mmd"
            output_path = temp / f"diagram-{diagram.index}.svg"
            input_path.write_text(diagram.source, encoding="utf-8")
            command = [*prefix, "-i", str(input_path), "-o", str(output_path)]
            result = subprocess.run(command, capture_output=True, text=True, check=False)
            if result.returncode != 0:
                detail = (result.stderr or result.stdout).strip().splitlines()
                summary = next((line.strip() for line in detail if line.strip().startswith("Error:")), "")
                if not summary:
                    summary = detail[-1].strip() if detail else f"renderer exited {result.returncode}"
                errors.append(f"diagram {diagram.index}, line {diagram.start_line}: Mermaid render failed: {summary}")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("proposal", type=Path, help="Markdown proposal to inspect")
    parser.add_argument(
        "--render",
        action="store_true",
        help="also validate syntax by rendering every Mermaid block with mmdc or npx Mermaid CLI",
    )
    args = parser.parse_args()

    if not args.proposal.is_file():
        print(f"error: file not found: {args.proposal}", file=sys.stderr)
        return 2

    markdown = args.proposal.read_text(encoding="utf-8")
    diagrams = extract_diagrams(markdown)
    if not diagrams:
        print(f"No Mermaid diagrams found in {args.proposal}")
        return 0

    errors: list[str] = []
    flowchart_count = 0
    for diagram in diagrams:
        if is_flowchart(diagram.source):
            flowchart_count += 1
            errors.extend(check_flowchart(diagram))

    if args.render:
        render_errors = render_check(diagrams)
        errors.extend(render_errors)
        if not render_errors:
            print(f"Mermaid CLI parsed and rendered all {len(diagrams)} diagram(s).")

    if errors:
        print(f"Found {len(errors)} issue(s) in {args.proposal}:")
        for error in errors:
            print(f"- {error}")
        return 1

    rendered = "; Mermaid CLI render passed" if args.render else ""
    print(
        f"Checked {len(diagrams)} Mermaid diagram(s), including {flowchart_count} flowchart(s), "
        f"in {args.proposal}: no decision-branch issues{rendered}."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
