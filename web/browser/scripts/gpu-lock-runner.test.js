import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { acquireGpuLock } from './gpu-lock-runner.js';

async function withTempLock(run) {
  const dir = await mkdtemp(join('/tmp', 'gpu-lock-test-'));
  try {
    await run(join(dir, 'shared', 'webgpu-exclusive.lock'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('GPU lock serializes concurrent work and releases for the next caller', async () => {
  await withTempLock(async (lockPath) => {
    let active = 0;
    let peak = 0;
    const task = async () => {
      const lock = await acquireGpuLock({ lockPath, waitMs: 2_000, pollMs: 5, ownerGraceMs: 10 });
      try {
        active += 1;
        peak = Math.max(peak, active);
        await delay(35);
        active -= 1;
      } finally {
        await lock.release();
      }
    };
    await Promise.all([task(), task(), task()]);
    assert.equal(peak, 1);
    assert.equal(active, 0);
  });
});

test('GPU lock reclaims a dead local owner atomically', async () => {
  await withTempLock(async (lockPath) => {
    await mkdir(lockPath, { recursive: true });
    await writeFile(join(lockPath, 'owner.json'), JSON.stringify({
      pid: 2_147_483_647,
      host: hostname(),
      startedAt: '2020-01-01T00:00:00.000Z',
      command: 'dead test process',
    }));
    const lock = await acquireGpuLock({ lockPath, waitMs: 1_000, pollMs: 5 });
    assert.equal(JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8')).pid, process.pid);
    await lock.release();
  });
});

test('GPU lock never reclaims a lock whose local owner process is alive', async () => {
  await withTempLock(async (lockPath) => {
    const held = await acquireGpuLock({ lockPath });
    try {
      await assert.rejects(
        acquireGpuLock({ lockPath, waitMs: 40, pollMs: 5 }),
        new RegExp(`Timed out waiting.*pid ${process.pid}.*${hostname()}`),
      );
      assert.equal(JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8')).pid, process.pid);
    } finally {
      await held.release();
    }
  });
});

test('GPU lock does not guess whether a remote-host owner is stale', async () => {
  await withTempLock(async (lockPath) => {
    await mkdir(lockPath, { recursive: true });
    await writeFile(join(lockPath, 'owner.json'), JSON.stringify({
      pid: 2_147_483_647,
      host: 'another-host',
      startedAt: '2020-01-01T00:00:00.000Z',
      command: 'remote process',
    }));
    await assert.rejects(
      acquireGpuLock({ lockPath, waitMs: 40, pollMs: 5 }),
      /owner: pid 2147483647 on another-host/,
    );
    assert.equal(JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8')).host, 'another-host');
  });
});

test('GPU lock preserves an owner directory with missing or unreadable metadata', async () => {
  await withTempLock(async (lockPath) => {
    await mkdir(lockPath, { recursive: true });
    await writeFile(join(lockPath, 'owner.json'), '{incomplete');
    await assert.rejects(
      acquireGpuLock({ lockPath, waitMs: 40, pollMs: 5 }),
      /owner metadata is not available yet or the owner is on another host/,
    );
    assert.equal(await readFile(join(lockPath, 'owner.json'), 'utf8'), '{incomplete');
  });
});
