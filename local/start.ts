import { localRuntimeOptionsFromEnvironment, startLocalRuntime } from "./runtime.ts";

const runtime = await startLocalRuntime(localRuntimeOptionsFromEnvironment());
process.stdout.write(`Proposal 18 local demo listening at http://127.0.0.1:${runtime.address.port}\n`);
process.stdout.write(`SQLite database: ${runtime.paths.databasePath}\n`);
process.stdout.write(`Object store: ${runtime.paths.objectDirectory}\n`);
process.stdout.write(`Static assets: ${runtime.paths.staticDirectory}\n`);
process.stdout.write(`Native replay worker: ${runtime.paths.nativeWorkerPath}\n`);
process.stdout.write(`Evaluator manifest: ${runtime.paths.evaluatorManifestPath}\n`);

const exitCode = await runtime.waitForShutdown();
if (exitCode !== 0) process.exit(exitCode);
