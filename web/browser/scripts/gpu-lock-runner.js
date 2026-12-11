import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mkdir, readFile, rename, rm, writeFile, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const OWNER_FILE = 'owner.json';

export function getSharedLockPath(cwd = process.cwd()) {
  if (process.env.GPU_LOCK_ROOT) return resolve(process.env.GPU_LOCK_ROOT, 'webgpu-exclusive.lock');
  const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], { cwd, encoding: 'utf8' }).trim();
  return join(resolve(cwd, commonDir), 'webgpu-exclusive.lock');
}

async function readOwner(lockPath) {
  try {
    return JSON.parse(await readFile(join(lockPath, OWNER_FILE), 'utf8'));
  } catch {
    return null;
  }
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function reclaimIfStale(lockPath) {
  try {
    await stat(lockPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    throw error;
  }

  const owner = await readOwner(lockPath);
  if (!owner) {
    // Without an owner PID we cannot prove the creator is dead. Leave this
    // lock in place and time out with diagnostics instead of risking overlap.
    return false;
  } else {
    // Never guess about a lock owned by another host. A stale remote lock needs
    // an explicit operator decision because local PID checks cannot validate it.
    if (owner.host !== hostname()) return false;
    if (processIsAlive(owner.pid)) return false;
  }

  const quarantine = `${lockPath}.stale-${randomUUID()}`;
  try {
    // Rename is atomic; only one contender can claim this stale directory.
    await rename(lockPath, quarantine);
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    if (['ENOTEMPTY', 'EEXIST'].includes(error?.code)) return false;
    throw error;
  }
  await rm(quarantine, { recursive: true, force: true });
  return true;
}

export async function acquireGpuLock({
  lockPath = getSharedLockPath(),
  waitMs = Number(process.env.GPU_LOCK_WAIT_MS ?? 600_000),
  pollMs = Number(process.env.GPU_LOCK_POLL_MS ?? 250),
  onWait = () => {},
} = {}) {
  await mkdir(dirname(lockPath), { recursive: true });
  const start = Date.now();
  let lastNotice = 0;

  while (true) {
    try {
      await mkdir(lockPath);
      const owner = {
        pid: process.pid,
        host: hostname(),
        startedAt: new Date().toISOString(),
        command: process.argv.slice(1).join(' '),
      };
      await writeFile(join(lockPath, OWNER_FILE), `${JSON.stringify(owner, null, 2)}\n`, { flag: 'wx' });
      let released = false;
      return {
        lockPath,
        owner,
        async release() {
          if (released) return;
          released = true;
          const currentOwner = await readOwner(lockPath);
          if (currentOwner?.pid === owner.pid && currentOwner?.host === owner.host && currentOwner?.startedAt === owner.startedAt) {
            await rm(lockPath, { recursive: true, force: true });
          }
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }

    const owner = await readOwner(lockPath);
    if (await reclaimIfStale(lockPath)) continue;
    if (Date.now() - start >= waitMs) {
      const detail = owner
        ? `pid ${owner.pid} on ${owner.host}, started ${owner.startedAt}, command: ${owner.command || '(unknown)'}`
        : 'owner metadata is not available yet or the owner is on another host';
      throw new Error(`Timed out waiting for exclusive WebGPU access at ${lockPath}; current owner: ${detail}`);
    }
    if (Date.now() - lastNotice > 5_000) {
      onWait(owner, lockPath);
      lastNotice = Date.now();
    }
    await delay(pollMs);
  }
}

export async function runWithGpuLock(command, args = [], options = {}) {
  const lock = await acquireGpuLock({
    ...options,
    onWait(owner, lockPath) {
      options.onWait?.(owner, lockPath);
      if (!options.onWait) {
        const current = owner
          ? `pid ${owner.pid} on ${owner.host}, started ${owner.startedAt}`
          : 'owner details are not ready';
        process.stderr.write(`Waiting for the repository-wide GPU lock (${current}).\n`);
      }
    },
  });
  process.stdout.write(`Acquired repository-wide GPU lock: ${lock.lockPath}\n`);
  const child = spawn(command, args, { stdio: 'inherit', cwd: options.cwd ?? process.cwd(), env: options.env ?? process.env });
  const forward = (signal) => child.kill(signal);
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);
  try {
    const code = await new Promise((resolveExit, reject) => {
      child.once('error', reject);
      child.once('close', (exitCode, signal) => resolveExit(exitCode ?? (signal ? 1 : 0)));
    });
    process.exitCode = code;
    return code;
  } finally {
    process.off('SIGINT', forward);
    process.off('SIGTERM', forward);
    await lock.release();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const [command, ...args] = process.argv.slice(2);
  if (!command) {
    process.stderr.write('Usage: node scripts/gpu-lock-runner.js <command> [args...]\n');
    process.exitCode = 2;
  } else {
    runWithGpuLock(command, args).catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    });
  }
}
