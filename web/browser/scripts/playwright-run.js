import { spawn } from "node:child_process";
import { createServer } from "node:net";

async function isPortAvailable(port) {
  for (const host of ["127.0.0.1", "::"]) {
    const server = createServer();
    const available = await new Promise((resolve, reject) => {
      server.once("error", error => {
        if (error.code === "EADDRINUSE") resolve(false);
        else reject(error);
      });
      server.listen({ port, host }, () => server.close(error => error ? reject(error) : resolve(true)));
    });
    if (!available) return false;
  }
  return true;
}

async function selectPort(variable, firstPort) {
  const configuredPort = process.env[variable];
  if (configuredPort !== undefined) {
    const port = Number(configuredPort);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new RangeError(`${variable} must be a port from 1 through 65535`);
    }
    if (!await isPortAvailable(port)) throw new Error(`${variable} port ${port} is already in use`);
    return port;
  }

  for (let port = firstPort; port <= 65_535; port++) {
    if (await isPortAvailable(port)) return port;
  }
  throw new Error(`No available port found from ${firstPort} onwards for ${variable}`);
}

if (process.argv.slice(2).includes("--project=live-local")
  && !process.env.P18_E2E_BASE_URL && !process.env.P18_PUBLIC_ORIGIN) {
  console.error("Set P18_E2E_BASE_URL to the running local service origin before starting the seeded live-service journey.");
  process.exit(1);
}

const env = {
  ...process.env,
  P18_APP_TEST_PORT: String(await selectPort("P18_APP_TEST_PORT", 4173)),
  P18_TEST_PORT: String(await selectPort("P18_TEST_PORT", 8000)),
};

console.log(`Playwright app preview: http://127.0.0.1:${env.P18_APP_TEST_PORT}`);
console.log(`Playwright local service: http://127.0.0.1:${env.P18_TEST_PORT}`);
const child = spawn("playwright", ["test", "--config", "playwright.unified.config.js", ...process.argv.slice(2)], {
  stdio: "inherit",
  shell: process.platform === "win32",
  env,
});

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.once("error", error => { console.error(error); process.exitCode = 1; });
child.once("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
