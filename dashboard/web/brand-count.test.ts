import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brandCountLabel, brandCounts, brandCountWords } from './brand-count.ts';

const limits = { ceiling: 100, unlimited: 1_000_000 };

test('the choices run up to the ceiling and end with no limit', () => {
  const counts = brandCounts(limits, 1);
  assert.deepEqual([counts[0], counts.at(-2), counts.at(-1)], [1, 100, 1_000_000]);
  assert.deepEqual(brandCounts({ ceiling: 4, unlimited: null }, 2), [1, 2, 3, 4], 'an older publisher keeps its own limit');
});

test('the number set now is always among the choices, once', () => {
  assert.deepEqual(brandCounts({ ceiling: 10, unlimited: null }, 12).slice(-2), [10, 12]);
  assert.equal(brandCounts(limits, 1_000_000).filter((n) => n === 1_000_000).length, 1);
  assert.equal(brandCounts(limits, 17).includes(17), true);
});

test('no limit is said in words, never as its number', () => {
  assert.deepEqual([brandCountLabel(1_000_000, limits), brandCountLabel(4, limits)], ['Unlimited', '4']);
  assert.deepEqual([brandCountWords(1, 1_000_000), brandCountWords(3, 1_000_000), brandCountWords(1_000_000, 1_000_000)], ['1 brand', '3 brands', 'unlimited brands']);
});
