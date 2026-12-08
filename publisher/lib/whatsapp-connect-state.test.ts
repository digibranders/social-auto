import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signState, verifyState } from './whatsapp-connect-state.ts';

const KEY = Buffer.from('0a'.repeat(32), 'hex');
const NOW = Date.parse('2026-12-04T10:00:00Z');

test('a signed state gives back the client and the number it was made for', () => {
  const state = signState({ brand: 'brandbasket', nonce: '0123456789abcdef0123' }, KEY, NOW);
  assert.deepEqual(verifyState(state, KEY, NOW + 1000), { brand: 'brandbasket', nonce: '0123456789abcdef0123' });
  assert.match(state, /^[A-Za-z0-9_.-]+$/, 'safe to put in an address');
});

test('a state that was changed, signed by another key, cut short or made up is refused', () => {
  const state = signState({ brand: 'brandbasket', nonce: '0123456789abcdef0123' }, KEY, NOW);
  const [payload, mac] = state.split('.') as [string, string];
  const forged = Buffer.from(JSON.stringify({ b: 'oyechats', n: '0123456789abcdef0123', e: NOW + 600_000 })).toString('base64url');
  for (const bad of [`${forged}.${mac}`, `${payload}.${mac.slice(0, -2)}AA`, payload, `${payload}.`, '', '.', 'a.b.c', 'not a state', `${payload}.${mac}.extra`]) assert.equal(verifyState(bad, KEY, NOW), null, bad);
  assert.equal(verifyState(state, Buffer.from('0b'.repeat(32), 'hex'), NOW), null);
});

test('a state runs out after ten minutes', () => {
  const state = signState({ brand: 'shop', nonce: '0123456789abcdef0123' }, KEY, NOW);
  assert.notEqual(verifyState(state, KEY, NOW + 9 * 60_000), null);
  assert.equal(verifyState(state, KEY, NOW + 11 * 60_000), null);
});

test('a signed payload with the wrong shape is refused even with a good signature', () => {
  const sign = (payload: unknown): string => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${signState({ brand: 'x', nonce: '0123456789abcdef0123' }, KEY, NOW).split('.')[1]}`;
  };
  assert.equal(verifyState(sign({ b: 1 }), KEY, NOW), null);
  assert.equal(verifyState(sign('text'), KEY, NOW), null);
});
