import { access, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createLocalApiServer, listenLocalApi } from "./http-api.ts";
import { LocalDomainService } from "./local-service.ts";
import { ReplaySupervisor } from "./replay-supervisor.ts";

const localDirectory = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(localDirectory, "..");
const databasePath = resolve(projectRoot, process.env.P18_DATABASE_PATH ?? "local/data/campaign.sqlite");
const replayExecutable = resolve(projectRoot, process.env.P18_REPLAY_EXECUTABLE ?? "build/native-proposal18/4917-replay-worker");
const staticDirectory = join(projectRoot, "web", "browser");
const port = Number(process.env.P18_PORT ?? "8000");

if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError("P18_PORT must be an integer from 0 through 65535");
await mkdir(dirname(databasePath), { recursive: true });

async function ensureReplayWorker(): Promise<void> {
  try { await access(replayExecutable); return; } catch { /* build below */ }
  const buildDirectory = dirname(replayExecutable);
  const commands = [
    ["cmake", ["-S", join(projectRoot, "c-impl"), "-B", buildDirectory, "-DCMAKE_BUILD_TYPE=Release", "-DI4917_BUILD_TESTS=OFF"]],
    ["cmake", ["--build", buildDirectory, "--target", "4917-replay-worker", "-j4"]],
  ] as const;
  for (const [command, args] of commands) {
    const result = spawnSync(command, [...args], { cwd: projectRoot, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  await access(replayExecutable);
}

await ensureReplayWorker();

const service = new LocalDomainService(databasePath);
service.ensureCampaign({
  campaignId: "demo-length-2",
  length: 2,
  evaluator: { semanticsRevision: "canonical-4917-v1", buildId: "browser-wasm-demo-v1" },
});
const server = createLocalApiServer(service, {
  staticDirectory,
  maxCandidatesPerUnit: "100",
  leaseDurationMs: 120_000,
});
const replaySupervisor = new ReplaySupervisor(service, { executablePath: replayExecutable });
replaySupervisor.start();
const address = await listenLocalApi(server, port);
process.stdout.write(`Proposal 18 local demo listening at http://127.0.0.1:${address.port}\n`);
process.stdout.write(`SQLite database: ${databasePath}\n`);

let closing = false;
const close = () => {
  if (closing) return;
  closing = true;
  server.close(() => {
    void replaySupervisor.stop().finally(() => {
      service.close();
      process.exit(0);
    });
  });
};
process.once("SIGINT", close);
process.once("SIGTERM", close);
