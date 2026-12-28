import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreCandidate, selectBest, SERVICE_BONUS } from './candidate-selection.ts';

test('a post about a stated service is preferred over an equally scored general one, and two services of one list can both be chosen', () => {
  const general = { id: 'g', factId: 'fg', headline: 'Our name speaks to our mission', proposition: 'the name and the mission', worth: 4 };
  const web = { id: 'w', factId: 'f1~1', headline: 'Does your website fall apart on a phone?', proposition: 'a website that works on every phone', worth: 4, focus: 'website development' };
  const soft = { id: 's', factId: 'f1~2', headline: 'Does your software fall apart on a phone?', proposition: 'software that works on every phone', worth: 4, focus: 'software development' };
  assert.ok(scoreCandidate(web, []) - scoreCandidate({ ...web, focus: undefined as never }, []) >= SERVICE_BONUS - 1e-9);
  const picked = selectBest([general, web, soft], 2);
  assert.deepEqual(picked.selected.map((c) => c.id).sort(), ['s', 'w'], 'both services win over the general one');
  assert.equal(picked.skipped.length, 0, 'sharing words across different services is not a repeated proposition');
  const twice = selectBest([web, { ...soft, focus: 'website development', factId: 'f1~3' }], 2);
  assert.equal(twice.selected.length, 1, 'the same service twice is still one proposition');
});

test('two posts never share a headline, even when the sentences they came from differ', () => {
  const at = (id: string, proposition: string) => ({ id, headline: 'A small change takes about 15 minutes', proposition, factId: id, worth: 1 } as unknown as Parameters<typeof selectBest>[0][number]);
  const choice = selectBest([at('f1', 'Updating your opening hours is quick and needs no developer at all.'), at('f2', 'Most edits we make for bakeries and salons are finished within a quarter hour.')], 2);
  assert.equal(choice.selected.length, 1);
  assert.deepEqual(choice.skipped.map((s) => s.reason), ['the same headline as a post already chosen']);
});

test('a headline already used in an earlier week is not chosen again', () => {
  const candidate = { id: 'c1', headline: 'A small change takes about 15 minutes', proposition: 'Anything at all about a different matter entirely.', factId: 'f9', worth: 1 } as unknown as Parameters<typeof selectBest>[0][number];
  const choice = selectBest([candidate], 1, { recent: ['A small change takes about 15 minutes.'] });
  assert.equal(choice.selected.length, 0);
});
