import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateAssignedUnitBackend } from './assigned-unit-backend.js';

test('CPU selection does not touch the GPU callback', async () => {
  let gpuCalls = 0;
  const result = await evaluateAssignedUnitBackend({ backend: 'cpu',
    gpu: async () => { gpuCalls++; throw new Error('must not run'); },
    cpu: async () => ({ result: 'whole assignment' }) });
  assert.equal(gpuCalls, 0);
  assert.deepEqual(result, { result: 'whole assignment', backendUsed: 'cpu', fallbackReason: null });
});

test('automatic GPU failure discards partial progress and restarts the whole assignment on CPU', async () => {
  const visitedByGpu = [];
  const visitedByCpu = [];
  const result = await evaluateAssignedUnitBackend({ backend: 'auto',
    gpu: async () => {
      visitedByGpu.push('first ID completed');
      throw new Error('readback failed');
    },
    cpu: async () => {
      visitedByCpu.push('start ID 1');
      visitedByCpu.push('start ID 2');
      return { result: 'CPU recomputed IDs 1 and 2' };
    } });
  assert.deepEqual(visitedByGpu, ['first ID completed']);
  assert.deepEqual(visitedByCpu, ['start ID 1', 'start ID 2']);
  assert.deepEqual(result, { result: 'CPU recomputed IDs 1 and 2', backendUsed: 'cpu', fallbackReason: 'readback failed' });
});

test('automatic GPU failure does not start CPU work after cancellation or expiry', async () => {
  let cpuCalls = 0;
  for (const stop of [{ cancelled: true }, { expired: true }]) {
    const result = await evaluateAssignedUnitBackend({ backend: 'auto',
      gpu: async () => { throw new Error('device lost'); },
      cpu: async () => { cpuCalls++; return {}; },
      stopReason: () => stop });
    assert.deepEqual(result, stop);
  }
  assert.equal(cpuCalls, 0);
});

test('explicit GPU failure remains an error instead of silently selecting CPU', async () => {
  let cpuCalls = 0;
  await assert.rejects(evaluateAssignedUnitBackend({ backend: 'gpu',
    gpu: async () => { throw new Error('no compatible adapter'); },
    cpu: async () => { cpuCalls++; return {}; } }), /no compatible adapter/);
  assert.equal(cpuCalls, 0);
});
