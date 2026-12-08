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
  assert.equal(data.contacts[0]?.stoppedAt, null);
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

test('visual flows: read strictly with their active people, the flow actions are allowed, publishing waits for the switch, and the problems come through', async () => {
  const good = { id: 'g1', name: 'Order', status: 'active', priority: 2, trigger: { type: 'keywords', keywords: ['order'] }, nodes: [{ id: 'start', type: 'start', x: 0, y: 0, config: {} }, { id: 'a', type: 'sendText', x: 10, y: 0, config: { text: 'hi' } }], edges: [{ from: 'start', fromPort: 'next', to: 'a' }] };
  const first = { ...good, id: 'g0', name: 'First', priority: 1 };
  const broken = { ...good, id: 'g2', nodes: [{ id: 'start', type: 'rocket', x: 0, y: 0 }] };
  const dangling = { ...good, id: 'g3', edges: [{ from: 'start', fromPort: 'next', to: 'nowhere' }] };
  answer = { status: 200, body: { ...published, flowSessions: { g1: 3 }, crm: { ...published.crm, flowGraphs: [good, broken, dangling, first] } } };
  const data = (await (await crmGet(get('?brand=fynix'))).json()) as CrmData;
  assert.deepEqual(data.flowGraphs.map((g) => [g.id, g.sessions, g.status]), [['g0', 0, 'active'], ['g1', 3, 'active']], 'unreadable flows are left out, the rest are in order');

  delete process.env['SOCIAL_PUBLISHING_ENABLED'];
  asked = [];
  assert.equal((await crmPost(post({ brand: 'fynix', action: 'publishFlowGraph', id: 'g1' }))).status, 503);
  assert.deepEqual(asked, []);
  answer = { status: 200, body: { ok: true, id: 'x', problems: ['The flow has no trigger.', 7], nodes: ['a'], hidden: 'no' } };
  for (const free of [{ action: 'createFlowGraph', name: 'x' }, { action: 'saveFlowGraph', id: 'g1', name: 'x', trigger: null, nodes: [], edges: [] }, { action: 'unpublishFlowGraph', id: 'g1' }, { action: 'deleteFlowGraph', id: 'g1' }, { action: 'reorderFlowGraphs', ids: ['g1'] }]) {
    assert.equal((await crmPost(post({ brand: 'fynix', ...free }))).status, 200, JSON.stringify(free));
  }
  assert.deepEqual(await (await crmPost(post({ brand: 'fynix', action: 'validateFlowGraph', id: 'g1' }))).json(), { ok: true, id: 'x', problems: ['The flow has no trigger.'], nodes: ['a'] });
  process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
  answer = { status: 409, body: { error: 'This flow cannot go live yet.', problems: ['Send Text has no message.'] } };
  const refused = await crmPost(post({ brand: 'fynix', action: 'publishFlowGraph', id: 'g1' }));
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: 'This flow cannot go live yet.', problems: ['Send Text has no message.'] });
});

test('connectors: the actions are allowed with only their fields, the saved header value is never echoed, and the address and sheet come back only for their actions', async () => {
  answer = { status: 200, body: { ok: true, id: 'c9', url: 'https://accounts.example/auth', sheet: 'Leads', secret: 'leak', headerValue: 'leak' } };
  const added = await crmPost(post({ brand: 'fynix', action: 'addHttpAuth', label: 'CRM', headerName: 'Authorization', headerValue: 'Bearer abc', evil: 'x' }));
  assert.deepEqual(await added.json(), { ok: true, id: 'c9' });
  assert.deepEqual(JSON.parse(firstCall()?.body ?? '{}'), { brand: 'fynix', action: 'addHttpAuth', label: 'CRM', headerName: 'Authorization', headerValue: 'Bearer abc' });
  assert.deepEqual(await (await crmPost(post({ brand: 'fynix', action: 'googleSheetsConnectUrl', connectionId: 'c1' }))).json(), { ok: true, id: 'c9', url: 'https://accounts.example/auth' });
  assert.deepEqual(await (await crmPost(post({ brand: 'fynix', action: 'createSheet', connectionId: 'c1', title: 'Leads', headers: ['Name'] }))).json(), { ok: true, id: 'c9', url: 'https://accounts.example/auth', sheet: 'Leads' });
  for (const free of [{ action: 'renameConnection', id: 'c1', label: 'New' }, { action: 'removeConnection', id: 'c1' }]) {
    const out = await (await crmPost(post({ brand: 'fynix', ...free }))).json();
    assert.deepEqual(out, { ok: true, id: 'c9' }, JSON.stringify(free));
  }
});

test('removing a connection that flows use is refused with the flow names', async () => {
  answer = { status: 409, body: { error: 'This connection is used by flows.', problems: ['Order', 'Lead'] } };
  const refused = await crmPost(post({ brand: 'fynix', action: 'removeConnection', id: 'c1' }));
  assert.equal(refused.status, 409);
  assert.deepEqual(((await refused.json()) as { problems: string[] }).problems, ['Order', 'Lead']);
});

test('a contact who sent STOP carries when they did', async () => {
  const stopped = { ...published, crm: { ...published.crm, stopped: { '919800000001': '2026-12-08T10:00:00.000Z' } } };
  globalThis.fetch = async () => Response.json(stopped);
  const data = (await (await crmGet(get('?brand=oyechats'))).json()) as CrmData;
  assert.equal(data.contacts[0]?.stoppedAt, '2026-12-08T10:00:00.000Z');
});

test('a campaign carries how many of its messages Meta refused to deliver', async () => {
  answer = { status: 200, body: { ...published, stats: { k1: { delivered: 1, read: 0, undelivered: 2 } } } };
  const data = (await (await crmGet(get('?brand=fynix'))).json()) as CrmData;
  assert.equal(data.campaigns[0]?.undelivered, 2);
});
