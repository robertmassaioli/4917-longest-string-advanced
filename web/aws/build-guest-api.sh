#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dist="$script_dir/dist/guest-api"
if [[ ! -x "$script_dir/node_modules/.bin/esbuild" ]]; then
  echo "Install aws dependencies first: npm ci --prefix '$script_dir'" >&2
  exit 1
fi
"$script_dir/build-lambda.sh"
mkdir -p "$dist"
cp "$script_dir/package.json" "$script_dir/package-lock.json" "$dist/"
npm ci --omit=dev --prefix "$dist"
cp "$script_dir/guest-campaigns.json" "$dist/"
"$script_dir/node_modules/.bin/esbuild" "$script_dir/http-api-lambda.ts" "$script_dir/guest-campaign-bootstrap.ts" "$script_dir/result-pipeline-lambda.ts" "$script_dir/contribution-snapshot-handler.ts" \
  --bundle --packages=external --platform=node --target=node22 --format=esm --outdir="$dist"
cp "$script_dir/guest-api-template.yaml" "$script_dir/dist/template.yaml"
node -e 'const fs=require("node:fs");const f=process.argv[1];const t=JSON.parse(fs.readFileSync(f,"utf8"));for(const r of Object.values(t.Resources)){if(r.Type==="AWS::Serverless::Function"&&(r.Properties.Handler.startsWith("result-pipeline-lambda.")||r.Properties.Handler.startsWith("contribution-snapshot-handler.")))r.Properties.CodeUri="guest-api/";}t.Resources.GuestApiFunction.Properties.CodeUri="guest-api/";t.Resources.GuestCampaignBootstrapFunction.Properties.CodeUri="guest-api/";fs.writeFileSync(f,JSON.stringify(t,null,2)+"\n")' "$script_dir/dist/template.yaml"
echo "Built guest API package at $dist"
