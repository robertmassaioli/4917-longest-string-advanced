import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";

test("Lambda bundle is relocatable and loads its adjacent native manifest outside the repository", async () => {
  const packageDir = await mkdtemp(join(tmpdir(), "p18-lambda-package-"));
  const oldCwd = process.cwd(), envKeys = ["REPLAY_JOBS_TABLE", "OUTBOX_TABLE", "PENDING_INDEX", "REPLAY_QUEUE_URL", "CHECKPOINT_BUCKET", "REPAIR_STATE_TABLE"] as const;
  const oldEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  try {
    const native = join(packageDir, "native"); await mkdir(native);
    await symlink(join(process.cwd(), "node_modules"), join(packageDir, "node_modules"));
    const executable = Buffer.from("packaged replay worker fixture");
    await writeFile(join(native, "4917-replay-worker"), executable);
    const digest = createHash("sha256").update(executable).digest("hex");
    await writeFile(join(native, "artifact-manifest.json"), JSON.stringify({ version: 1, executable: "4917-replay-worker",
      sha256: digest, buildId: `sha256:${digest}`, semanticsRevision: "machine-v1" }));
    const bundle = join(packageDir, "lambda-entry.mjs");
    await build({ entryPoints: [new URL("./lambda-entry.ts", import.meta.url).pathname], outfile: bundle,
      bundle: true, packages: "external", platform: "node", target: "node22", format: "esm" });
    const bundledSource = await readFile(bundle, "utf8");
    assert.doesNotMatch(bundledSource, /\bfrom\s+["']\.\.?\//, "bundle must not keep repository-relative imports");
    process.chdir(tmpdir());
    for (const key of envKeys) process.env[key] = ({ REPLAY_JOBS_TABLE: "jobs", OUTBOX_TABLE: "outbox", PENDING_INDEX: "pending",
      REPLAY_QUEUE_URL: "https://sqs.example.test/replay", CHECKPOINT_BUCKET: "checkpoints", REPAIR_STATE_TABLE: "repair" } as Record<string, string>)[key];
    const module = await import(`${pathToFileURL(bundle).href}?relocated=1`);
    assert.equal(typeof module.replayHandler, "function");
    assert.equal(typeof module.outboxStreamHandler, "function");
    assert.equal(typeof module.replayRepairHandler, "function");
    assert.deepEqual(await module.outboxStreamHandler({ Records: [] }), { batchItemFailures: [] });
  } finally {
    process.chdir(oldCwd);
    for (const key of envKeys) { if (oldEnv[key] === undefined) delete process.env[key]; else process.env[key] = oldEnv[key]; }
    await rm(packageDir, { recursive: true, force: true });
  }
});

test("replay-only template uses bounded Scheduler recovery, stream reads, and queue-age alarms", async () => {
  const template = await readFile(new URL("./replay-only-template.yaml", import.meta.url), "utf8");
  assert.match(template, /Type: ScheduleV2/);
  assert.match(template, /DynamoDBStreamReadPolicy:/);
  assert.match(template, /MetricName: ApproximateAgeOfOldestMessage/);
  assert.match(template, /MaximumConcurrency: !Ref ReplayConcurrency/);
  assert.match(template, /ReservedConcurrentExecutions: 1/);
  assert.match(template, /DeletionPolicy: Retain/);
});
