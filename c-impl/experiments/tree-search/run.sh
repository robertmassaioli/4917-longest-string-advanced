#!/bin/bash
# Builds and runs the evaluator. Same arguments as evaluate.cpp; the default is the campaign test.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; impl="$here/../.."; out="$(mktemp -d)"; trap 'rm -rf "$out"' EXIT
c++ -std=c++17 -O3 -flto -Wall -Wextra -I"$impl/include" -I"$impl/src" "$here/evaluate.cpp" "$impl/src/machine.cpp" -o "$out/evaluate"
if [ $# -eq 0 ]; then set -- 10 64 777; fi
"$out/evaluate" "$@"
