import { spawn } from "node:child_process";
import { createServer } from "node:net";

const firstPort = Number(process.env.PLAYWRIGHT_UI_PORT ?? 9323);
if (!Number.isInteger(firstPort) || firstPort < 1 || firstPort > 65_535) {
  throw new RangeError("PLAYWRIGHT_UI_PORT must be a port from 1 through 65535");
}

async function isPortAvailable(port) {
  const server = createServer();
  return await new Promise((resolve, reject) => {
    server.once("error", error => {
      if (error.code === "EADDRINUSE") resolve(false);
      else reject(error);
    });
    server.listen(port, "127.0.0.1", () => server.close(error => error ? reject(error) : resolve(true)));
  });
}

let port = firstPort;
while (port <= 65_535 && !await isPortAvailable(port)) port++;
if (port > 65_535) throw new Error(`No available Playwright UI port from ${firstPort} onwards`);

console.log(`Starting Playwright UI at http://127.0.0.1:${port}`);
const child = spawn("playwright", ["test", "--config", "app/playwright.config.js", "--ui",
  "--ui-host", "127.0.0.1", "--ui-port", String(port)], { stdio: "inherit", shell: process.platform === "win32" });

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.once("error", error => { console.error(error); process.exitCode = 1; });
child.once("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
