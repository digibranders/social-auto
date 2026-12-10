import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFlowGraph, readTrigger, type FlowGraph } from './whatsapp-flow-model.ts';
import { advance, matchGraph, startRun, validateFlow, type FlowSession } from './whatsapp-flows.ts';
import { parseWhatsAppWebhook } from './whatsapp.ts';

const NOW = Date.parse('2026-12-01T10:00:00Z');

const make = (id: string, trigger: unknown, priority = 0): FlowGraph =>
  parseFlowGraph({
    id,
    name: id,
    status: 'active',
    priority,
    trigger,
    nodes: [
      { id: 'start', type: 'start', x: 0, y: 0, config: {} },
      { id: 'a', type: 'sendText', x: 1, y: 0, config: { text: 'Hi' } },
    ],
    edges: [{ from: 'start', fromPort: 'next', to: 'a' }],
  });
const said = (text: string, more: { fromAd?: boolean; adId?: string; typed?: boolean } = {}) => ({ text, known: true, typed: true, ...more });
const starts = (flow: FlowGraph, text: string): boolean => matchGraph([flow], said(text)) !== null;

test('each keyword has its own way of matching and its own capitals rule', () => {
  const flow = make('f', { type: 'keywords', keywords: ['hi', 'PRICE', 'order'], options: { PRICE: { match: 'exact', caseSensitive: true }, order: { match: 'startsWith' } } });
  assert.ok(starts(flow, 'oh HI there'));
  assert.ok(starts(flow, 'PRICE'));
  assert.equal(starts(flow, 'price'), false);
  assert.equal(starts(flow, 'the PRICE'), false);
  assert.ok(starts(flow, 'Order 12'));
  assert.equal(starts(flow, 'my order'), false);
});

test('an old flow with one setting for every keyword reads and matches as before', () => {
  const old = { type: 'keywords', keywords: ['Hi', 'Yo'], match: 'exact', caseSensitive: true };
  assert.deepEqual(readTrigger(old, 'flow'), old);
  const flow = make('f', old);
  assert.ok(starts(flow, 'Hi'));
  assert.equal(starts(flow, 'hi'), false);
  assert.equal(starts(flow, 'oh Hi'), false);
});

test('per-keyword settings replace the old shared one, and plain ones are not stored', () => {
  assert.deepEqual(readTrigger({ type: 'keywords', keywords: ['Hi', 'Yo'], match: 'exact', options: { Yo: {} } }, 'flow'), { type: 'keywords', keywords: ['hi', 'yo'], options: { hi: { match: 'exact' } } });
  assert.deepEqual(readTrigger({ type: 'keywords', keywords: ['Hi'], options: {} }, 'flow'), { type: 'keywords', keywords: ['hi'] });
  assert.deepEqual(readTrigger({ type: 'keywords', keywords: ['constructor'], options: {} }, 'flow'), { type: 'keywords', keywords: ['constructor'] });
  assert.throws(() => readTrigger({ type: 'keywords', keywords: ['a'], options: { a: { match: 'soundsLike' } } }, 'flow'), /way to match/);
});

test('an ad trigger reads any ad, or the listed ad ids, and refuses a list with none to go live', () => {
  assert.deepEqual(readTrigger({ type: 'ad' }, 'flow'), { type: 'ad' });
  assert.deepEqual(readTrigger({ type: 'ad', adIds: ['12', ' 12 ', '34', ''] }, 'flow'), { type: 'ad', adIds: ['12', '34'] });
  assert.throws(() => readTrigger({ type: 'ad', adIds: ['abc'] }, 'flow'), /digits/);
  assert.throws(() => readTrigger({ type: 'ad', adIds: Array.from({ length: 21 }, (_v, i) => String(i)) }, 'flow'), /20/);
  const context = { templates: [], groups: [] };
  assert.deepEqual(validateFlow(make('f', { type: 'ad' }), context), []);
  assert.match(validateFlow(make('f', { type: 'ad', adIds: [] }), context).join(' '), /ad ID/);
});

test('an ad arrival starts its flow ahead of word flows, a listed ad before any ad', () => {
  const words = make('words', { type: 'anyMessage' }, 0);
  const any = make('any', { type: 'ad' }, 1);
  const one = make('one', { type: 'ad', adIds: ['555'] }, 2);
  const flows = [words, any, one];
  assert.equal(matchGraph(flows, said('hello', { fromAd: true, adId: '555' }))?.id, 'one');
  assert.equal(matchGraph(flows, said('hello', { fromAd: true, adId: '999' }))?.id, 'any');
  assert.equal(matchGraph(flows, said('[image]', { fromAd: true, typed: false }))?.id, 'any');
  assert.equal(matchGraph(flows, said('hello'))?.id, 'words');
  assert.equal(matchGraph([one], said('hello', { fromAd: true, adId: '999' })), null);
});

test("the webhook keeps the id of the ad a person came from", () => {
  const post = (referral: unknown) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '1' }, messages: [{ id: 'm', from: '919800000001', type: 'text', text: { body: 'hi' }, referral }] } }] }] });
  assert.equal(parseWhatsAppWebhook(post({ source_type: 'ad', source_id: '555' }), NOW).messages[0]?.adId, '555');
  assert.equal(parseWhatsAppWebhook(post({ source_type: 'ad', source_id: 'x y' }), NOW).messages[0]?.adId, undefined);
  assert.equal(parseWhatsAppWebhook(post({ source_type: 'post', source_id: '555' }), NOW).messages[0]?.adId, undefined);
});

test('the answer that ends a run is still handed back to be kept', () => {
  const flow = parseFlowGraph({
    id: 'f',
    name: 'f',
    status: 'active',
    priority: 0,
    trigger: { type: 'anyMessage' },
    nodes: [
      { id: 'start', type: 'start', x: 0, y: 0, config: {} },
      { id: 'q', type: 'askText', x: 1, y: 0, config: { question: 'City?', variable: 'city', retryText: '' } },
    ],
    edges: [{ from: 'start', fromPort: 'next', to: 'q' }],
  });
  const asked = startRun(flow, { phone: '919800000001' }, NOW);
  const done = advance(asked.session as FlowSession, { kind: 'text', text: 'Pune' }, { flow, now: NOW, windowOpen: true });
  assert.equal(done.session, null);
  assert.equal(done.vars?.['city'], 'Pune');
});

