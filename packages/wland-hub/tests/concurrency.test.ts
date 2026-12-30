import assert from 'node:assert/strict';
import test from 'node:test';
import { runWithConcurrency } from '../src/concurrency.js';

test('runWithConcurrency handles empty input without invoking worker', async () => {
  let called = 0;
  await runWithConcurrency([], 4, async () => {
    called += 1;
  });
  assert.equal(called, 0);
});

test('runWithConcurrency bounds active workers and processes all items', async () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8];
  const visited = new Set<number>();
  let active = 0;
  let maxActive = 0;

  await runWithConcurrency(items, 3, async (item) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    visited.add(item);
    active -= 1;
  });

  assert.equal(maxActive, 3);
  assert.equal(visited.size, items.length);
});

test('runWithConcurrency short-circuits remaining items and rethrows the first error', async () => {
  const started: number[] = [];
  const firstBoom = new Error('first failure');
  const secondBoom = new Error('second failure');

  await assert.rejects(
    () =>
      runWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item) => {
        started.push(item);
        if (item === 0) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw firstBoom;
        }
        if (item === 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw secondBoom;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }),
    (err: unknown) => err === firstBoom,
  );

  // Only the two initially started items should have run before short-circuiting.
  assert.deepEqual(started.sort((a, b) => a - b), [0, 1]);
});
