import assert from "node:assert/strict";
import { mkdtemp, access, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { afterEach, test } from "node:test";
import { reservePort } from "./port-reservation.js";

const reservations = [];
let lockDirectory;

afterEach(async () => {
  await Promise.all(reservations.splice(0).map(reservation => reservation.release()));
  if (lockDirectory) await rm(lockDirectory, { recursive: true, force: true });
  lockDirectory = undefined;
});

async function createLockDirectory() {
  lockDirectory = await mkdtemp(join(tmpdir(), "p18-port-reservation-test-"));
  return lockDirectory;
}

async function listenOnFreePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return { port, close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

test("concurrent runners reserve different ports atomically", async () => {
  const dir = await createLockDirectory();
  const first = await listenOnFreePort();
  await first.close();
  const selected = await Promise.all([
    reservePort("P18_TEST_PORT", first.port, { env: {}, lockDirectory: dir, lastPort: first.port + 1 }),
    reservePort("P18_TEST_PORT", first.port, { env: {}, lockDirectory: dir, lastPort: first.port + 1 }),
  ]);
  reservations.push(...selected);

  assert.deepEqual(selected.map(value => value.port).sort((a, b) => a - b), [first.port, first.port + 1]);
});

test("externally occupied ports are skipped", async () => {
  const dir = await createLockDirectory();
  const occupied = await listenOnFreePort();
  const next = await listenOnFreePort();
  await next.close();
  const reservation = await reservePort("P18_TEST_PORT", occupied.port, {
    env: {}, lockDirectory: dir, lastPort: Math.max(occupied.port, next.port),
  });
  reservations.push(reservation);

  assert.notEqual(reservation.port, occupied.port);
  await occupied.close();
});

test("release removes the reservation so a configured port can be reused", async () => {
  const dir = await createLockDirectory();
  const free = await listenOnFreePort();
  await free.close();
  const reservation = await reservePort("P18_TEST_PORT", free.port, {
    env: { P18_TEST_PORT: String(free.port) }, lockDirectory: dir,
  });
  reservations.push(reservation);

  await reservation.release();
  await assert.rejects(access(join(dir, `port-${free.port}.lock`)), { code: "ENOENT" });
  const replacement = await reservePort("P18_TEST_PORT", free.port, {
    env: { P18_TEST_PORT: String(free.port) }, lockDirectory: dir,
  });
  reservations.push(replacement);
});

test("configured port conflicts fail instead of silently selecting another port", async () => {
  const dir = await createLockDirectory();
  const free = await listenOnFreePort();
  await free.close();
  const reservation = await reservePort("P18_TEST_PORT", free.port, {
    env: { P18_TEST_PORT: String(free.port) }, lockDirectory: dir,
  });
  reservations.push(reservation);

  await assert.rejects(reservePort("P18_TEST_PORT", free.port, {
    env: { P18_TEST_PORT: String(free.port) }, lockDirectory: dir,
  }), /already in use or reserved/);
});
