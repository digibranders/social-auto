import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { GET as whatsappGet, POST as whatsappPost } from '../api/whatsapp.ts';
import { createSession, SESSION_COOKIE } from '../lib/security.ts';

const originalFetch = globalThis.fetch;
type Call = { url: string; method: string; auth: string | null; body: string };
let asked: Call[] = [];
const firstCall = (): Call | undefined => asked[0];

const message = { id: 'wamid.1', direction: 'in', contact: '919800000001', contactName: 'Asha', type: 'text', text: 'Hi ref:SPRING1', at: '2026-12-04T09:00:00.000Z', phoneNumberId: 'pn-1', ref: 'SPRING1' };

const published = {
  brand: 'fynix',
  clients: [{ brand: 'fynix', phoneNumberId: '555000111', conversations: 1 }],
  unassigned: 0,
  clientNumber: { brand: 'fynix', phoneNumberId: '555000111', wabaId: null, source: 'saved' },
  setup: { send: true, webhook: true, waba: false },
  number: null,
  numberError: null,
  conversations: [{ contact: '919800000001', name: 'Asha', last: message, lastInboundAt: message.at, windowOpen: true, windowLeftMs: 3_600_000 }],
  messages: [message],
  leads: [{ ref: 'SPRING1', messages: 1, people: 1, firstAt: message.at, lastAt: message.at }],
  token: 'must not pass',
};

beforeEach(() => {
  process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
  process.env['SESSION_SECRET'] = 'session-secret';
  process.env['EDIT_URL'] = 'http://127.0.0.1:4021';
  process.env['EDIT_SECRET'] = 'edit-secret-0123456789';
  asked = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(input), method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('authorization'), body: String(init?.body ?? '') });
    return new Response(JSON.stringify(published), { status: 200 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env['SOCIAL_PUBLISHING_ENABLED'];
});

const cookie = `${SESSION_COOKIE}=${createSession('session-secret', Date.now())}`;
const get = (query = '', signedIn = true): Request => new Request(`https://dash.example/api/whatsapp${query}`, { headers: signedIn ? { cookie } : {} });
const post = (body: unknown, opts: { signedIn?: boolean; origin?: boolean } = {}): Request =>
  new Request('https://dash.example/api/whatsapp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: 'dash.example', ...(opts.origin === false ? {} : { origin: 'https://dash.example' }), ...(opts.signedIn === false ? {} : { cookie }) },
    body: JSON.stringify(body),
  });

test('a signed-in person reads the conversations through the server, which adds the secret and passes on only what the screen understands', async () => {
  const answer = await whatsappGet(get());
  assert.equal(answer.status, 200);
  assert.deepEqual([asked[0]?.url, asked[0]?.auth], ['http://127.0.0.1:4021/api/whatsapp?brand=unassigned', 'Bearer edit-secret-0123456789']);
  const body = (await answer.json()) as { conversations: { contact: string; name: string | null; lastText: string; windowOpen: boolean }[]; messages: unknown[]; leads: { ref: string }[] };
  assert.equal('token' in body, false);
  // What the screen draws from: the conversations must arrive in the shape the page reads, not be lost on the way.
  assert.deepEqual(body.conversations.map((c) => [c.contact, c.name, c.lastText, c.windowOpen]), [['919800000001', 'Asha', 'Hi ref:SPRING1', true]]);
  assert.equal(body.messages.length, 1);
  assert.deepEqual(body.leads.map((l) => l.ref), ['SPRING1']);
  assert.equal((await whatsappGet(get('', false))).status, 401);
  assert.equal(asked.length, 1);
});

test('asking to check the number is passed on, and nothing else in the question is', async () => {
  await whatsappGet(get('?brand=fynix&check=1&evil=1'));
  assert.equal(asked[0]?.url, 'http://127.0.0.1:4021/api/whatsapp?brand=fynix&check=1');
  await whatsappGet(get('?brand=fynix&check=0'));
  assert.equal(asked[1]?.url, 'http://127.0.0.1:4021/api/whatsapp?brand=fynix');
});

test('the client asked for is checked before anything reaches the publisher', async () => {
  for (const bad of ['?brand=Bad%20Name', '?brand=../x', '?brand=']) assert.equal((await whatsappGet(get(bad))).status, 400, bad);
  assert.deepEqual(asked, []);
  assert.equal((await whatsappPost(post({ brand: 'Bad Name', to: '919800000001', text: 'Hi' }))).status, 400);
  assert.deepEqual(asked, []);
});

test('a reply and a team change carry the client they are for, and a number is given or taken with only its own parts', async () => {
  await whatsappPost(post({ brand: 'fynix', to: '919800000001', text: 'Hi' }));
  await whatsappPost(post({ brand: 'fynix', action: 'resolve', contact: '919800000001', by: 'Steve' }));
  await whatsappPost(post({ action: 'resolve', contact: '919800000001', by: 'Steve' }));
  assert.deepEqual(asked.map((c) => JSON.parse(c.body)), [
    { brand: 'fynix', to: '919800000001', text: 'Hi' },
    { brand: 'fynix', action: 'resolve', contact: '919800000001', by: 'Steve' },
    { brand: 'unassigned', action: 'resolve', contact: '919800000001', by: 'Steve' },
  ]);
  asked = [];
  delete process.env['SOCIAL_PUBLISHING_ENABLED'];
  assert.equal((await whatsappPost(post({ action: 'setNumber', brand: 'fynix', phoneNumberId: ' 555000111 ', wabaId: '', token: ' EAAB ', extra: 'ignored' }))).status, 200);
  assert.equal((await whatsappPost(post({ action: 'removeNumber', brand: 'fynix' }))).status, 200);
  assert.deepEqual(asked.map((c) => JSON.parse(c.body)), [{ action: 'setNumber', brand: 'fynix', phoneNumberId: '555000111', token: 'EAAB' }, { action: 'removeNumber', brand: 'fynix' }]);
  asked = [];
  for (const bad of [
    { action: 'setNumber', brand: 'unassigned', phoneNumberId: '555000111' },
    { action: 'setNumber', brand: 'fynix', phoneNumberId: 'abc' },
    { action: 'setNumber', brand: 'fynix', phoneNumberId: '555000111', wabaId: 'x' },
    { action: 'setNumber', brand: 'fynix', phoneNumberId: '555000111', token: 'two words' },
    { action: 'removeNumber', brand: 'unassigned' },
  ]) assert.equal((await whatsappPost(post(bad))).status, 400, JSON.stringify(bad));
  assert.deepEqual(asked, []);
});

test('when the publisher fails the screen gets a bad gateway, and without the server setting it is told so', async () => {
  globalThis.fetch = (async () => new Response('x', { status: 500 })) as typeof fetch;
  assert.equal((await whatsappGet(get())).status, 502);
  delete process.env['EDIT_URL'];
  assert.equal((await whatsappGet(get())).status, 503);
});

test('a reply needs a signed-in person from this site, a real number and some words, and only then reaches the publisher with the write secret', async () => {
  assert.equal((await whatsappPost(post({ to: '919800000001', text: 'Hi' }, { signedIn: false }))).status, 401);
  assert.equal((await whatsappPost(post({ to: '919800000001', text: 'Hi' }, { origin: false }))).status, 403);
  for (const bad of [{ text: 'Hi' }, { to: '+919800000001', text: 'Hi' }, { to: '12345', text: 'Hi' }, { to: '919800000001', text: '   ' }, { to: '919800000001', text: 5 }, { to: '919800000001', text: 'x'.repeat(5000) }]) {
    assert.equal((await whatsappPost(post(bad))).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(asked, [], 'nothing reached the publisher');
  const ok = await whatsappPost(post({ to: ' 919800000001 ', text: ' Thanks! ', extra: 'ignored' }));
  assert.equal(ok.status, 200);
  assert.deepEqual([firstCall()?.url, firstCall()?.method, firstCall()?.auth, JSON.parse(firstCall()?.body ?? '{}')], ['http://127.0.0.1:4021/api/whatsapp', 'POST', 'Bearer edit-secret-0123456789', { brand: 'unassigned', to: '919800000001', text: 'Thanks!' }]);
});

test('while publishing is switched off no reply goes out and nothing is passed on', async () => {
  delete process.env['SOCIAL_PUBLISHING_ENABLED'];
  const refused = await whatsappPost(post({ to: '919800000001', text: 'Hi' }));
  assert.equal(refused.status, 503);
  assert.match(((await refused.json()) as { error: string }).error, /switched off/);
  assert.deepEqual(asked, []);
});

test('what the publisher says about a refused reply is shown, and an unexpected failure is a bad gateway', async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'WhatsApp only allows a free-form reply for 24 hours after the customer writes.' }), { status: 409 })) as typeof fetch;
  const refused = await whatsappPost(post({ to: '919800000001', text: 'Hi' }));
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { error: string }).error, /24 hours/);
  globalThis.fetch = (async () => new Response('x', { status: 500 })) as typeof fetch;
  assert.equal((await whatsappPost(post({ to: '919800000001', text: 'Hi' }))).status, 502);
});

test('a team change needs a signed-in person from this site, and a bad one never reaches the publisher', async () => {
  assert.equal((await whatsappPost(post({ action: 'resolve', contact: '919800000001', by: 'Steve' }, { signedIn: false }))).status, 401);
  assert.equal((await whatsappPost(post({ action: 'resolve', contact: '919800000001', by: 'Steve' }, { origin: false }))).status, 403);
  const bad = [
    { action: 'resolve', contact: '919800000001' },
    { action: 'resolve', contact: '919800000001', by: '' },
    { action: 'resolve', contact: '919800000001', by: 'x'.repeat(41) },
    { action: 'reopen', by: 'Steve' },
    { action: 'reopen', contact: 'bad contact!', by: 'Steve' },
    { action: 'assign', contact: '919800000001', assignee: 'x'.repeat(41), by: 'Steve' },
    { action: 'saveReply', title: '', text: 'words' },
    { action: 'saveReply', title: 'Title', text: 'x'.repeat(1025) },
    { action: 'deleteReply', id: 'not valid!' },
    { action: 'explode' },
  ];
  for (const one of bad) assert.equal((await whatsappPost(post(one))).status, 400, JSON.stringify(one));
  assert.deepEqual(asked, [], 'nothing reached the publisher');
});

test('a team change is passed on with only its own parts, and does not depend on the publishing switch', async () => {
  delete process.env['SOCIAL_PUBLISHING_ENABLED'];
  const cases: [Record<string, unknown>, Record<string, unknown>][] = [
    [{ action: 'resolve', contact: '919800000001', by: ' Steve ', extra: 'ignored' }, { action: 'resolve', contact: '919800000001', by: 'Steve' }],
    [{ action: 'reopen', contact: '919800000001', by: 'Steve' }, { action: 'reopen', contact: '919800000001', by: 'Steve' }],
    [{ action: 'assign', contact: '919800000001', assignee: ' Priya ', by: 'Steve' }, { action: 'assign', contact: '919800000001', assignee: 'Priya', by: 'Steve' }],
    [{ action: 'assign', contact: '919800000001', assignee: null, by: 'Steve' }, { action: 'assign', contact: '919800000001', assignee: null, by: 'Steve' }],
    [{ action: 'saveReply', title: ' Hours ', text: ' Open daily ', by: 'ignored' }, { action: 'saveReply', title: 'Hours', text: 'Open daily' }],
    [{ action: 'deleteReply', id: 'a1b2-c3', secret: 'ignored' }, { action: 'deleteReply', id: 'a1b2-c3' }],
  ];
  for (const [sent] of cases) assert.equal((await whatsappPost(post(sent))).status, 200, JSON.stringify(sent));
  assert.deepEqual(asked.map((call) => JSON.parse(call.body)), cases.map(([, expected]) => ({ brand: 'unassigned', ...expected })));
  assert.ok(asked.every((call) => call.auth === 'Bearer edit-secret-0123456789' && call.method === 'POST'));
  asked = [];
  assert.equal((await whatsappPost(post({ to: '919800000001', text: 'Hi' }))).status, 503, 'a reply to a customer still waits for the switch');
  assert.deepEqual(asked, []);
});

test('a saved reply the publisher made is given back to the screen, and a refusal is shown with its reason', async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, reply: { id: 'r1', title: 'Hours', text: 'Open daily' }, secret: 'leak' }), { status: 200 })) as typeof fetch;
  const saved = await whatsappPost(post({ action: 'saveReply', title: 'Hours', text: 'Open daily' }));
  assert.deepEqual(await saved.json(), { ok: true, reply: { id: 'r1', title: 'Hours', text: 'Open daily' } });
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'A saved reply with that title already exists.' }), { status: 409 })) as typeof fetch;
  const refused = await whatsappPost(post({ action: 'saveReply', title: 'Hours', text: 'Open daily' }));
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { error: string }).error, /already exists/);
});
