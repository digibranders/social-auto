import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCrm } from './whatsapp-crm.ts';

const answer = (crm: Record<string, unknown>, usage?: unknown): unknown => ({ brand: 'fynix', setup: { send: true, waba: true }, crm, stats: {}, leads: [], events: null, ...(usage === undefined ? {} : { usage }) });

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

test('the daily count and limit are read, and missing or broken numbers read as zero', () => {
  assert.deepEqual(parseCrm(answer({}, { sentToday: 40, cap: 250 })).usage, { sentToday: 40, cap: 250 });
  assert.deepEqual(parseCrm(answer({})).usage, { sentToday: 0, cap: 0 });
  assert.deepEqual(parseCrm(answer({}, { sentToday: -3, cap: 'many' })).usage, { sentToday: 0, cap: 0 });
});

test('saved connections are read strictly: only known kinds, status and plain meta, and no secret ever passes', () => {
  const data = parseCrm({
    ...(answer({}) as object),
    connections: [
      { id: 'c1', kind: 'googleSheets', label: 'Main Google', status: 'ok', meta: { email: 'a@b.com', token: 'x'.repeat(3), n: 5 }, createdAt: '2026-12-04T09:00:00.000Z', secret: 'v1.leak' },
      { id: 'c2', kind: 'httpAuth', label: 'CRM key', status: 'needsReconnect', meta: { headerName: 'X-Api-Key' }, createdAt: '2026-12-04T09:00:00.000Z' },
      { id: 'c3', kind: 'ftp', label: 'x', status: 'ok', meta: {}, createdAt: '2026-12-04T09:00:00.000Z' },
      { id: '', kind: 'httpAuth', label: 'x', status: 'ok', meta: {}, createdAt: '2026-12-04T09:00:00.000Z' },
    ],
    connectors: { googleSheets: true },
  });
  assert.deepEqual(data.connections.map((c) => [c.id, c.kind, c.status]), [['c1', 'googleSheets', 'ok'], ['c2', 'httpAuth', 'needsReconnect']]);
  assert.deepEqual(data.connections[0]?.meta, { email: 'a@b.com', token: 'xxx' });
  assert.equal(JSON.stringify(data).includes('leak'), false);
  assert.deepEqual(data.connectors, { googleSheets: true });
});

test('an answer without connections reads as none, and Google as not set up', () => {
  const data = parseCrm(answer({}));
  assert.deepEqual(data.connections, []);
  assert.deepEqual(data.connectors, { googleSheets: false });
});
