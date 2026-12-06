#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { runProfile } from "./harness.mjs";
import { markdownReport } from "./report.mjs";

function args(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (!key.startsWith("--")) throw new Error(`unexpected argument: ${key}`);
    if (["--allow-remote", "--confirm-high-load", "--enable-reference-stress"].includes(key)) result[key.slice(2)] = true;
    else { const value = argv[++i]; if (!value || value.startsWith("--")) throw new Error(`${key} requires a value`); result[key.slice(2)] = value; }
  }
  return result;
}

async function main() {
  const options = args(process.argv.slice(2));
  if (!options.profile || !options.url || !options.output) throw new Error("usage: node cli.mjs --profile profile.json --url http://127.0.0.1:PORT --output report.json [--allow-remote] [--confirm-high-load]");
  const target = new URL(options.url);
  const loopback = target.hostname === "localhost" || target.hostname === "127.0.0.1" || target.hostname === "[::1]";
  if (!loopback && !options.allowRemote) throw new Error("remote targets are disabled; pass --allow-remote only for an explicitly authorized isolated target");
  const profile = JSON.parse(await readFile(options.profile, "utf8"));
  if (profile.classification === "reference stress; explicit enable required" && !options.enableReferenceStress) {
    throw new Error("this is a Proposal 018 reference stress profile; pass --enable-reference-stress to run it intentionally");
  }
  const requests = profile.routes.reduce((sum, route) => sum + Math.min(route.maxRequests, Math.ceil(route.ratePerSecond * route.durationSeconds)), 0);
  const offeredRate = profile.routes.reduce((sum, route) => sum + route.ratePerSecond, 0);
  if ((requests > 10_000 || offeredRate > 100) && !options.confirmHighLoad) throw new Error(`profile offers ${requests} requests at ${offeredRate} requests/s; pass --confirm-high-load for an explicitly authorized test`);
  const report = await runProfile(profile, { baseUrl: target.toString() });
  await writeFile(options.output, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(options.output.replace(/\.json$/i, ".md"), markdownReport(report));
  process.stdout.write(`Wrote ${options.output} and ${options.output.replace(/\.json$/i, ".md")}\n`);
}

main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 2; });
