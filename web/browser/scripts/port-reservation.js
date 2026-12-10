import { mkdir } from "node:fs/promises";
import { closeSync, openSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

const DEFAULT_LOCK_DIRECTORY = join(tmpdir(), "p18-playwright-port-reservations");

export async function isPortAvailable(port) {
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

async function reserveCandidate(port, lockDirectory, onReserve) {
  const path = join(lockDirectory, `port-${port}.lock`);
  let descriptor;
  try {
    descriptor = openSync(path, "wx");
  } catch (error) {
    if (error.code === "EEXIST") return null;
    throw error;
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    closeSync(descriptor);
    try { unlinkSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
  };
  const reservation = { port, release };
  onReserve(reservation);
  try {
    writeSync(descriptor, `${process.pid}\n`);
    if (!await isPortAvailable(port)) {
      await release();
      return null;
    }
    return reservation;
  } catch (error) {
    await release();
    throw error;
  }
}

export async function reservePort(variable, firstPort, {
  env = process.env,
  lockDirectory = DEFAULT_LOCK_DIRECTORY,
  lastPort = 65_535,
  onReserve = () => {},
} = {}) {
  await mkdir(lockDirectory, { recursive: true });
  const configuredPort = env[variable];
  if (configuredPort !== undefined) {
    const port = Number(configuredPort);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new RangeError(`${variable} must be a port from 1 through 65535`);
    }
    const reservation = await reserveCandidate(port, lockDirectory, onReserve);
    if (!reservation) throw new Error(`${variable} port ${port} is already in use or reserved by another Playwright run`);
    return reservation;
  }

  for (let port = firstPort; port <= lastPort; port++) {
    const reservation = await reserveCandidate(port, lockDirectory, onReserve);
    if (reservation) return reservation;
  }
  throw new Error(`No available port found from ${firstPort} onwards for ${variable}`);
}
