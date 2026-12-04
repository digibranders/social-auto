import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCrm } from './whatsapp-crm.ts';

const answer = (crm: Record<string, unknown>): unknown => ({ brand: 'fynix', setup: { send: true, waba: true }, crm, stats: {}, leads: [], events: null });

test('a client with no default replies reads as having none', () => {
  assert.deepEqual(parseCrm(answer({})).defaults, { welcome: null, fallback: null });
});

test('default replies are read with their words, buttons and switch; the cooldown records are not shown', () => {
  const data = parseCrm(answer({ defaults: { welcome: { enabled: true, reply: 'Hi!', buttons: ['Pricing'] }, fallback: { enabled: false, reply: 'Sorry' }, fallbackAt: { '919800000001': '2026-12-04T10:00:00Z' } } }));
  assert.deepEqual(data.defaults, { welcome: { enabled: true, reply: 'Hi!', buttons: ['Pricing'] }, fallback: { enabled: false, reply: 'Sorry', buttons: [] } });
});

test('a default reply with no words is left out instead of breaking the page', () => {
  assert.deepEqual(parseCrm(answer({ defaults: { welcome: { enabled: true, reply: '' }, fallback: 'nonsense' } })).defaults, { welcome: null, fallback: null });
});
