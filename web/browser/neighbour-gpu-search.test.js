import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { NEIGHBOUR_BLOCK_SIZE, NEIGHBOUR_QUEUE_SIZES, createWinnerGroups, neighbourJobGroups, nextNeighbourJobBlocks,
  wholeNeighbourBlocks } from './neighbour-gpu-search.js';

const BLOCK = BigInt(NEIGHBOUR_BLOCK_SIZE);

test('finds the whole blocks inside a range', () => {
  assert.deepEqual(wholeNeighbourBlocks(0n, 1n << 36n), { from: 0n, to: 1n << 36n });
  assert.deepEqual(wholeNeighbourBlocks(BLOCK - 1n, 3n * BLOCK + 1n), { from: BLOCK, to: 3n * BLOCK });
  assert.equal(wholeNeighbourBlocks(1n, 2n * BLOCK - 1n), null);
  assert.equal(wholeNeighbourBlocks(5n, 6n), null);
  assert.deepEqual(wholeNeighbourBlocks((1n << 64n) - BLOCK, 1n << 64n), { from: (1n << 64n) - BLOCK, to: 1n << 64n });
});

test('jobs cover a range once, in order, in at most two groups', () => {
  for (const jobBlocks of [1, 5, 16, 17, 32, 99]) for (const groupBlocks of [1, 16]) {
    const from = 7n * BLOCK, to = 108n * BLOCK;
    let at = from;
    while (at < to) {
      const groups = neighbourJobGroups(at, to, jobBlocks, groupBlocks);
      assert.ok(groups.length >= 1 && groups.length <= 2);
      for (const { first, blocks } of groups) {
        assert.equal(first, at);
        assert.ok(blocks >= 1 && blocks <= groupBlocks);
        at += BigInt(blocks) * BLOCK;
      }
    }
    assert.equal(at, to);
  }
});

test('job size settles near the target time on fast and slow GPUs', () => {
  const settle = (msPerBlock, start = 1) => {
    let blocks = start;
    for (let job = 0; job < 20; job++) blocks = nextNeighbourJobBlocks(blocks, blocks * msPerBlock, 32);
    return blocks;
  };
  assert.equal(settle(0.5), 32);
  assert.equal(settle(500), 1);
  assert.equal(settle(500, 32), 1);
  for (const msPerBlock of [4, 7, 13, 40]) {
    const blocks = settle(msPerBlock);
    assert.ok(blocks * msPerBlock <= 100 && blocks * msPerBlock >= 25, `${blocks} blocks of ${msPerBlock} ms`);
  }
});

test('one block always fits the smallest queues, and a buffer fits the default limits', async () => {
  const smallest = NEIGHBOUR_QUEUE_SIZES.at(-1);
  assert.equal(smallest.groupBlocks, 1);
  // Waiting programs are separate families, and one that forks stands for at least 16.
  assert.ok(smallest.pending >= NEIGHBOUR_BLOCK_SIZE && smallest.forks >= NEIGHBOUR_BLOCK_SIZE / 16);
  for (const { forks, pending } of NEIGHBOUR_QUEUE_SIZES) assert.ok(Math.max(forks, pending) * 16 <= 128 * 2 ** 20);
  const shader = await readFile(new URL('./solver-search-neighbours.wgsl', import.meta.url), 'utf8');
  const limit = Number(shader.match(/FIRST_LIMIT: u32 = (\d+)u/)[1]);
  assert.equal(limit % 2, 0);
});

test('only groups that hold a final best score are run again', () => {
  const scores = values => Uint32Array.from({ length: 16 }, (_, index) => values[index + 1] ?? 0);
  const group = (n, values) => ({ first: 0xdeadbee100000000n + BigInt(n) * BLOCK, blocks: 1, bestByLength: scores(values) });
  const winners = createWinnerGroups({ 12: { bestScore: 40n }, 13: { bestScore: null } });
  winners.note(group(1, { 16: 100, 15: 60 }));
  winners.note(group(2, { 16: 120, 12: 39 }));
  winners.note(group(3, { 16: 120, 14: 15 })); // ties, and a score too low to record
  winners.note(group(4, { 16: 119, 12: 40 })); // ties a winner found before
  assert.deepEqual(winners.groups().map(({ first }) => Number((first - 0xdeadbee100000000n) / BLOCK)), [1, 2, 3, 4]);
  assert.equal(winners.hasWinner(scores({ 16: 119, 15: 59 })), false);
  assert.equal(winners.hasWinner(scores({ 16: 119, 15: 60 })), true);
  winners.note(group(5, { 16: 121, 15: 61, 12: 41 }));
  assert.deepEqual(winners.groups().map(({ first }) => Number((first - 0xdeadbee100000000n) / BLOCK)), [5]);
  assert.deepEqual(createWinnerGroups().groups(), []);
  const listed = { 12: { bestScore: 41n, winners: [{ id: '1' }] }, 15: { bestScore: 61n, winners: [{ id: '2' }] },
    16: { bestScore: 121n, winners: [{ id: '3' }] } };
  winners.checkListed(listed);
  assert.throws(() => winners.checkListed({ ...listed, 16: { bestScore: 120n, winners: [{ id: '3' }] } }), /could not list/);
  assert.throws(() => winners.checkListed({ ...listed, 15: { bestScore: null, winners: [] } }), /could not list/);
});
