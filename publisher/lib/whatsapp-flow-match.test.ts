import assert from 'node:assert/strict';
import { test } from 'node:test';
import { patternMatches, safePattern } from './whatsapp-flow-match.ts';

test('patterns that could hold the server for seconds are refused', () => {
  for (const bad of ['a?'.repeat(30) + 'a'.repeat(30), 'a{0,2}'.repeat(8) + 'b', '(a|a)'.repeat(10) + 'b', '.*.*.*.*x']) assert.equal(safePattern(bad), false, bad);
  for (const fine of ['order \\d{4}', '^hi+$', 'price|cost|rate', '(?:order|invoice)\\s*#?\\d+', '[a-z?*+]{3}']) assert.equal(safePattern(fine), true, fine);
});

test('the worst allowed pattern still answers quickly', () => {
  const started = process.hrtime.bigint();
  assert.equal(patternMatches(['a*a*b?x'], 'a'.repeat(4000), false), false);
  assert.equal(patternMatches(['(a|a)(a|a)(a|a)(a|a)(a|a)b'], 'a'.repeat(4000), false), false);
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 500);
});
