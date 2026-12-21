import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EvidenceFact } from './evidence.ts';
import { expandServiceLists, serviceItems } from './service-list.ts';

const fact = (id: string, text: string, over: Partial<EvidenceFact> = {}): EvidenceFact => ({
  id, category: 'capability', text, qualifiers: [], source: { url: 'https://acme.test/about', contentHash: 'sha256:x', quote: text, context: '', heading: '', regionType: 'prose', pageRole: 'other' },
  associationStatus: 'confirmed', attribution: 'brand', intent: 'claim', values: { numbers: [], prices: [], currencies: [], periods: [], units: [] }, language: 'en', status: 'usable', reasonCodes: [], capturedAt: '2026-12-01T00:00:00Z', ...over,
});

test('a sentence that lists what the business offers gives one item per service, each exactly as the page wrote it', () => {
  assert.deepEqual(serviceItems('We offer a wide range of services, including website development, software development, Google ads, and SEO.'), ['website development', 'software development', 'Google ads', 'SEO']);
  assert.deepEqual(serviceItems('Services such as audits and migrations.'), ['audits', 'migrations']);
  assert.deepEqual(serviceItems('We cover everything, including design, hosting or support'), ['design', 'hosting', 'support']);
});

test('text that is not a short list of services gives nothing', () => {
  assert.equal(serviceItems('We help B2B companies establish their presence, boost engagement, and drive results.'), null, 'a list without a lead-in word');
  assert.equal(serviceItems('Our plans, including one that runs for twelve months and renews each year unless you cancel it first.'), null, 'one long item is not a list');
  assert.equal(serviceItems('Includes SEO.'), null, 'one item is not a list');
  assert.equal(serviceItems('We offer things including a, b, c, d, e, f, g, h, i, j.'), null, 'too many items');
  assert.equal(serviceItems(''), null);
});

test('each service becomes its own fact with the same words and quote, a new id, and a focus; the original stays', () => {
  const original = fact('f1', 'We offer a wide range of services, including website development, software development, Google ads, and SEO.');
  const out = expandServiceLists([original]);
  assert.equal(out.length, 4);
  assert.deepEqual(out.map((f) => [f.id, f.focus, f.derivedFrom]), [['f1~1', 'website development', 'f1'], ['f1~2', 'software development', 'f1'], ['f1~3', 'Google ads', 'f1'], ['f1~4', 'SEO', 'f1']]);
  for (const f of out) {
    assert.equal(f.text, original.text, 'the words are the page\'s own, unchanged');
    assert.equal(f.source.quote, original.source.quote);
    assert.ok(f.text.includes(f.focus as string), 'the focus is an exact piece of the sentence');
  }
});

test('only usable claims the business makes about itself are expanded', () => {
  const text = 'We offer services including design, hosting and support.';
  assert.equal(expandServiceLists([fact('a', text, { status: 'needs_review' })]).length, 0);
  assert.equal(expandServiceLists([fact('b', text, { intent: 'question' as never })]).length, 0);
  assert.equal(expandServiceLists([fact('c', text, { attribution: 'third_party' as never })]).length, 0);
  assert.equal(expandServiceLists([fact('p', 'Plans including Basic, Pro and Enterprise.', { category: 'commercial_term' })]).length, 0, 'prices and plans are not services');
  assert.equal(expandServiceLists([fact('d', text)]).length, 3);
  assert.equal(expandServiceLists([fact('e', 'We offer services including design, hosting and support.'), fact('e2', 'We offer services including design, hosting and support.')]).length, 6, 'ids differ by fact, so the same sentence on two pages is expanded for each');
});

import { applyReview, decide, emptyReview } from './fact-review.ts';
import { offerableFacts } from './fact-assignment.ts';

test("the owner's decision about a list sentence covers the services made from it, and the services are never named by the owner", () => {
  const original = fact('f1', 'We offer services including design, hosting and support.');
  const all = [original, ...expandServiceLists([original])];
  assert.equal(applyReview(all, null).facts.length, 4);
  assert.equal(applyReview(all, decide(emptyReview(), all, ['f1'], 'rejected', new Date())).facts.length, 0, 'removing the sentence removes its services');
  assert.equal(applyReview(all, decide(emptyReview(), all, ['f1'], 'approved', new Date())).facts.length, 4, 'confirming the sentence keeps its services');
  assert.throws(() => decide(emptyReview(), all, ['f1~'], 'approved', new Date()), /no fact has the id/);
});

test('services of one sentence are each offered, not collapsed into one because they share words', () => {
  const original = fact('f1', 'We offer services including design, hosting and support.');
  const offered = offerableFacts([original, ...expandServiceLists([original])]);
  assert.deepEqual(offered.map((f) => f.focus), [undefined, 'design', 'hosting', 'support']);
});

import { assignmentLines } from './planner.ts';

test('the writer is told which one service a post is about, and told nothing extra for an ordinary fact', () => {
  const original = fact('f1', 'We offer services including design, hosting and support.');
  const [design] = expandServiceLists([original]) as [EvidenceFact];
  const withFocus = assignmentLines([{ pillar: 'problem', brief: 'A need the offer meets.' }], [[design]]);
  assert.match(withFocus, /about one item of that sentence only: "design"/);
  assert.match(withFocus, /without mentioning the others/);
  assert.doesNotMatch(assignmentLines([{ pillar: 'problem', brief: 'A need the offer meets.' }], [[original]]), /one item of that sentence/);
});

import { isLabelNotMessage } from './fact-boilerplate.ts';
import { rankFacts } from './fact-assignment.ts';

test('labels are not offered as post messages, and a service of a stated list leads the ranking over page order', () => {
  const button = fact('b', 'Book a 15-minute call');
  const list = fact('f1', 'We offer services including design, hosting and support.', { source: { ...fact('x', 'y').source, pageRole: 'other' } });
  const other = fact('o', 'We help B2B companies establish their presence and grow with our expert team.', { source: { ...fact('x', 'y').source, pageRole: 'home' } });
  assert.deepEqual(offerableFacts([button, other]).map((f) => f.id), ['o']);
  const all = offerableFacts([other, list, ...expandServiceLists([list])]);
  assert.equal(rankFacts(all, [])[0]?.focus, 'design');
  assert.equal(isLabelNotMessage(list.text), false);
});
