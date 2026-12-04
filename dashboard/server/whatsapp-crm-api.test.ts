import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { GET as crmGet, POST as crmPost } from '../api/whatsapp-crm.ts';
import { createSession, SESSION_COOKIE } from '../lib/security.ts';
import type { CrmData } from '../shared/whatsapp-crm.ts';

const originalFetch = globalThis.fetch;
type Call = { url: string; method: string; auth: string | null; body: string };
let asked: Call[] = [];
const firstCall = (): Call | undefined => asked[0];
let answer: { status: number; body: unknown } = { status: 200, body: {} };

const published = {
  brand: 'fynix',
  setup: { send: true, waba: true, token: 'must not pass' },
  crm: {
    contacts: [{ id: 'c1', phone: '919800000001', name: 'Asha', groups: ['vip'], optIn: 'yes', source: 'import', createdAt: '2026-12-04T09:00:00.000Z' }, { id: 'bad', phone: 'abc', createdAt: 'x' }],
    groups: ['vip'],
    templates: [{ id: 't1', name: 'spring_offer', language: 'en', category: 'MARKETING', body: 'Hi {{1}}', status: 'approved', examples: ['x'] }],
    campaigns: [{ id: 'k1', name: 'Spring', templateId: 't1', group: 'vip', params: ['{name}'], createdAt: '2026-12-04T09:00:00.000Z', status: 'done', sent: 3, failed: 1, skipped: 2, results: [{ phone: '919800000001' }] }],
    sequences: [{ id: 's1', name: 'Welcome', enabled: true, group: 'vip', steps: [{ delayHours: 0, templateId: 't1', params: [] }, { delayHours: 24, templateId: 't1', params: [] }] }],
    enrollments: [{ contactId: 'c1', sequenceId: 's1', step: 1, nextAt: '2026-12-05T09:00:00.000Z' }, { contactId: 'c2', sequenceId: 's1', step: 2, nextAt: '2026-12-05T09:00:00.000Z' }],
    flows: [{ id: 'f1', name: 'Price', enabled: false, keywords: ['price'], reply: 'Plans start at 999', addToGroup: 'vip' }],
  },
};

beforeEach(() => {
  process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
  process.env['SESSION_SECRET'] = 'session-secret';
  process.env['EDIT_URL'] = 'http://127.0.0.1:4021';
  process.env['EDIT_SECRET'] = 'edit-secret-0123456789';
  asked = [];
  answer = { status: 200, body: published };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(input), method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('authorization'), body: String(init?.body ?? '') });
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env['SOCIAL_PUBLISHING_ENABLED'];
});

const cookie = `${SESSION_COOKIE}=${createSession('session-secret', Date.now())}`;
const get = (query: string, signedIn = true): Request => new Request(`https://dash.example/api/whatsapp-crm${query}`, { headers: signedIn ? { cookie } : {} });
const post = (body: unknown, opts: { signedIn?: boolean; origin?: boolean } = {}): Request =>
  new Request('https://dash.example/api/whatsapp-crm', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: 'dash.example', ...(opts.origin === false ? {} : { origin: 'https://dash.example' }), ...(opts.signedIn === false ? {} : { cookie }) },
    body: JSON.stringify(body),
  });

test('the customer book is read through the server, strictly: what the screen does not understand is left out', async () => {
  const response = await crmGet(get('?brand=fynix'));
  assert.equal(response.status, 200);
  assert.equal(asked[0]?.url, 'http://127.0.0.1:4021/api/whatsapp-crm?brand=fynix');
  assert.equal(asked[0]?.auth, 'Bearer edit-secret-0123456789');
  const text = await response.text();
  assert.equal(text.includes('must not pass'), false);
  // The server already read the answer strictly, so this is the shape the screen uses as it is (reading it again would drop everything).
  const data = JSON.parse(text) as CrmData;
  assert.deepEqual(data.contacts.map((c) => c.phone), ['919800000001'], 'the unreadable contact is dropped');
  assert.deepEqual(data.campaigns.map((c) => [c.sent, c.failed, c.skipped]), [[3, 1, 2]]);
  assert.deepEqual(data.sequences.map((s) => [s.waiting, s.finished]), [[1, 1]], 'a contact past the last step is finished; the other is still in progress');
});

test('only a signed-in person can read it, and only for a real client name', async () => {
  assert.equal((await crmGet(get('?brand=fynix', false))).status, 401);
  for (const bad of ['', '?brand=unassigned', '?brand=Bad%20Name', '?brand=../x']) assert.equal((await crmGet(get(bad))).status, 400, bad);
  assert.deepEqual(asked, []);
});

test('an action must be signed in, from this site, known, and for a real client; only its own fields go on', async () => {
  assert.equal((await crmPost(post({ brand: 'fynix', action: 'addGroup', name: 'vip' }, { signedIn: false }))).status, 401);
  assert.equal((await crmPost(post({ brand: 'fynix', action: 'addGroup', name: 'vip' }, { origin: false }))).status, 403);
  for (const bad of [{ brand: 'fynix', action: 'explode' }, { brand: 'fynix', action: 'toString' }, { brand: 'fynix' }, { action: 'addGroup', name: 'x' }, { brand: 'unassigned', action: 'addGroup', name: 'x' }]) {
    assert.equal((await crmPost(post(bad))).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(asked, []);
  answer = { status: 200, body: { ok: true, id: 'new-id', secret: 'leak', results: [1] } };
  const done = await crmPost(post({ brand: 'fynix', action: 'addContact', phone: '919800000001', name: 'Asha', evil: 'dropped' }));
  assert.deepEqual(await done.json(), { ok: true, id: 'new-id' });
  assert.deepEqual(JSON.parse(firstCall()?.body ?? '{}'), { brand: 'fynix', action: 'addContact', phone: '919800000001', name: 'Asha' });
});

test('sending a campaign, or turning on a sequence, a flow or a default reply, waits for the publishing switch; everything else does not', async () => {
  delete process.env['SOCIAL_PUBLISHING_ENABLED'];
  for (const blocked of [{ action: 'sendCampaign', id: 'k1' }, { action: 'runSequences' }, { action: 'setSequenceEnabled', id: 's1', enabled: true }, { action: 'setFlowEnabled', id: 'f1', enabled: true }, { action: 'setDefaultEnabled', kind: 'welcome', enabled: true }]) {
    assert.equal((await crmPost(post({ brand: 'fynix', ...blocked }))).status, 503, JSON.stringify(blocked));
  }
  assert.deepEqual(asked, []);
  for (const free of [{ action: 'setSequenceEnabled', id: 's1', enabled: false }, { action: 'setFlowEnabled', id: 'f1', enabled: false }, { action: 'setDefaultEnabled', kind: 'welcome', enabled: false }, { action: 'setDefaultReply', kind: 'welcome', reply: 'Hi', buttons: [] }, { action: 'clearDefaultReply', kind: 'fallback' }, { action: 'addGroup', name: 'x' }, { action: 'submitTemplate', id: 't1' }, { action: 'syncTemplates' }]) {
    assert.equal((await crmPost(post({ brand: 'fynix', ...free }))).status, 200, JSON.stringify(free));
  }
});

test('the secret of the events address comes back once, only for that action', async () => {
  answer = { status: 200, body: { ok: true, secret: 'abc123' } };
  assert.deepEqual(await (await crmPost(post({ brand: 'fynix', action: 'setEvents', url: 'https://example.com/hook' }))).json(), { ok: true, secret: 'abc123' });
  assert.deepEqual(await (await crmPost(post({ brand: 'fynix', action: 'clearEvents' }))).json(), { ok: true });
});

test('a refusal from the publisher is shown with its reason, and an unexpected failure is a bad gateway', async () => {
  answer = { status: 409, body: { error: 'A saved reply with that title already exists.' } };
  const refused = await crmPost(post({ brand: 'fynix', action: 'addGroup', name: 'vip' }));
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { error: string }).error, /already exists/);
  answer = { status: 500, body: {} };
  assert.equal((await crmPost(post({ brand: 'fynix', action: 'addGroup', name: 'vip' }))).status, 502);
  delete process.env['EDIT_URL'];
  assert.equal((await crmPost(post({ brand: 'fynix', action: 'addGroup', name: 'vip' }))).status, 503);
});
