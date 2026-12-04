import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inTurn } from './in-turn.ts';

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test('tasks with the same key run one at a time, in the order they were asked for', async () => {
  const log: string[] = [];
  const task = (name: string, ms: number) => async (): Promise<string> => {
    log.push(`${name} start`);
    await pause(ms);
    log.push(`${name} end`);
    return name;
  };
  const results = await Promise.all([inTurn('k', task('a', 20)), inTurn('k', task('b', 1)), inTurn('k', task('c', 5))]);
  assert.deepEqual(results, ['a', 'b', 'c']);
  assert.deepEqual(log, ['a start', 'a end', 'b start', 'b end', 'c start', 'c end']);
});

test('tasks with different keys do not wait for each other', async () => {
  const log: string[] = [];
  const slow = inTurn('one', async () => {
    await pause(30);
    log.push('slow');
  });
  const quick = inTurn('two', async () => {
    log.push('quick');
  });
  await Promise.all([slow, quick]);
  assert.deepEqual(log, ['quick', 'slow']);
});

test('a task that fails reports to its own caller only, and the ones behind it still run', async () => {
  const failing = inTurn('f', async () => {
    throw new Error('boom');
  });
  const after = inTurn('f', async () => 'still ran');
  await assert.rejects(failing, /boom/);
  assert.equal(await after, 'still ran');
});

test('a later task starts fresh once the queue has emptied', async () => {
  assert.equal(await inTurn('x', async () => 1), 1);
  await pause(5);
  assert.equal(await inTurn('x', async () => 2), 2);
});
