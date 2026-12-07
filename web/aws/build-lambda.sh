#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/../.." && pwd)"
dist="$script_dir/dist"
native="$dist/native"
semantics_revision="${REPLAY_SEMANTICS_REVISION:-machine-v1}"

if [[ ! -x "$script_dir/node_modules/.bin/esbuild" ]]; then
  echo "Install aws dependencies first: npm ci --prefix '$script_dir'" >&2
  exit 1
fi
if [[ "$(uname -s)" == Linux ]]; then
  compiler="${CXX:-c++}"
  mkdir -p "$native"
  "$compiler" -std=c++17 -O2 -DNDEBUG -Wall -Wextra -Wpedantic -I"$repo_root/c-impl/include" \
    "$repo_root/c-impl/src/machine.cpp" "$repo_root/c-impl/src/replay_worker.cpp" -o "$native/4917-replay-worker"
else
  command -v docker >/dev/null || { echo "Docker is required to build the Linux Lambda replay worker" >&2; exit 1; }
  mkdir -p "$native"
  docker run --rm --platform linux/amd64 -v "$repo_root:/src:ro" -v "$native:/out" public.ecr.aws/amazonlinux/amazonlinux:2023 \
    bash -lc 'dnf install -y gcc-c++ >/dev/null && c++ -std=c++17 -O2 -DNDEBUG -Wall -Wextra -Wpedantic -I/src/c-impl/include /src/c-impl/src/machine.cpp /src/c-impl/src/replay_worker.cpp -o /out/4917-replay-worker'
fi
chmod 755 "$native/4917-replay-worker"
digest="$(node -e 'const c=require("node:crypto"),f=require("node:fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))' "$native/4917-replay-worker")"
node -e 'const fs=require("node:fs");const [path,sha,semantics]=process.argv.slice(1);fs.writeFileSync(path,JSON.stringify({version:1,executable:"4917-replay-worker",sha256:sha,buildId:`sha256:${sha}`,semanticsRevision:semantics},null,2)+"\n")' \
  "$native/artifact-manifest.json" "$digest" "$semantics_revision"
cp "$script_dir/package.json" "$script_dir/package-lock.json" "$dist/"
npm ci --omit=dev --prefix "$dist"
"$script_dir/node_modules/.bin/esbuild" "$script_dir/lambda-entry.ts" --bundle --packages=external --platform=node --target=node22 --format=esm \
  --outfile="$dist/lambda-entry.mjs"
cp "$script_dir/replay-only-template.yaml" "$dist/template.yaml"
echo "Built replay Lambda package at $dist (worker sha256:$digest; semantics $semantics_revision)"
