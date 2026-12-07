import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { lambdaArtifactPaths } from "./lambda-artifact.ts";

test("native artifacts resolve beside the Lambda bundle after the package moves", () => {
  const paths = lambdaArtifactPaths(pathToFileURL("/tmp/deployed-function/lambda-entry.mjs").href, "4917-replay-worker");
  assert.equal(paths.root, "/tmp/deployed-function");
  assert.equal(paths.executablePath, "/tmp/deployed-function/native/4917-replay-worker");
  assert.equal(paths.manifestPath, "/tmp/deployed-function/native/artifact-manifest.json");
  assert.throws(() => lambdaArtifactPaths(pathToFileURL("/tmp/deployed-function/lambda-entry.mjs").href, "../worker"), /basename/);
});
