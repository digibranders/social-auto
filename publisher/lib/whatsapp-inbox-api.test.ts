import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

const EDIT = 'edit-secret';
const NUMBER = '1234567890';
let dir = '';

process.env['EDIT_SECRET'] = EDIT;
process.env['WHATSAPP_PHONE_NUMBER_ID'] = NUMBER;
process.env['WHATSAPP_ACCESS_TOKEN'] = 'SECRET-TOKEN';
delete process.env['WHATSAPP_GRAPH_URL'];

const { GET, POST } = await import('../api/whatsapp.ts');
const { loadWhatsApp, loadWhatsAppTeam, saveWhatsApp } = await import('./store.ts');

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-inbox-'));
  process.env['LOCAL_STORE_DIR'] = dir;
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const authed = { authorization: `Bearer ${EDIT}` };
const URL_ = 'https://social.example/api/whatsapp';
const get = (query = ''): Request => new Request(`${URL_}${query}`, { headers: authed });
const send = (body: unknown): Request => new Request(URL_, { method: 'POST', headers: { ...authed, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const ago = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();
const incoming = (id: string, contact: string, at: string) => ({ id, direction: 'in' as const, contact, type: 'text', text: id, at, phoneNumberId: NUMBER });
const meta = () => mock.method(globalThis, 'fetch', async (url: string | URL) => Response.json(String(url).endsWith('/media') ? { id: '700000000001' } : { messages: [{ id: `wamid.${Math.random()}` }] }));
const body = async (response: Response): Promise<any> => response.json();

test('an old conversation still has its messages when others are newer', async () => {
  const old = incoming('old-one', '919800000009', ago(5000));
  const newer = Array.from({ length: 320 }, (_, i) => incoming(`n${i}`, '919800000001', ago(400 - i)));
  await saveWhatsApp({ messages: [old, ...newer] }, null);
  const answer = await body(await GET(get('?contact=919800000009')));
  assert.deepEqual(answer.messages.map((m: { id: string }) => m.id), ['old-one']);
});

test('opening a chat clears its unread count, and a person\'s reply assigns it and pauses the bot', async () => {
  const contact = '919800000002';
  const current = await loadWhatsApp();
  await saveWhatsApp({ messages: [...current.file.messages, incoming('u1', contact, ago(3)), incoming('u2', contact, ago(2))] }, current.etag);
  const find = async () => (await body(await GET(get()))).conversations.find((c: { contact: string }) => c.contact === contact);
  assert.equal((await find()).unread, 2);
  assert.equal((await POST(send({ action: 'markRead', contact }))).status, 200);
  assert.equal((await find()).unread, 0);
  const fetchMock = meta();
  try {
    assert.equal((await POST(send({ to: contact, text: 'Hello', by: 'brandbasket:u7' }))).status, 200);
  } finally {
    fetchMock.mock.restore();
  }
  assert.equal((await find()).assignee, 'u7');
  const { file } = await loadWhatsAppTeam(null);
  assert.ok(file.chats[contact]?.humanAt);
});

test('a hidden-number conversation can be resolved', async () => {
  const contact = 'IN.1234567890abc';
  const current = await loadWhatsApp();
  await saveWhatsApp({ messages: [...current.file.messages, incoming('h1', contact, ago(1))] }, current.etag);
  assert.equal((await POST(send({ action: 'resolve', contact, by: 'brandbasket:u7' }))).status, 200);
});

test('inbox settings are kept and answered, and sharing hands new conversations out', async () => {
  assert.deepEqual((await body(await GET(get()))).inbox, { reopenToAgent: true, pauseBot: true, autoAssign: false, agents: [] });
  assert.equal((await POST(send({ action: 'setInboxSettings', autoAssign: true, agents: ['a1'], by: 'brandbasket:u7' }))).status, 200);
  const current = await loadWhatsApp();
  await saveWhatsApp({ messages: [...current.file.messages, incoming('fresh', '919800000003', new Date(Date.now() + 1000).toISOString())] }, current.etag);
  const answer = await body(await GET(get()));
  assert.equal(answer.inbox.autoAssign, true);
  assert.equal(answer.conversations.find((c: { contact: string }) => c.contact === '919800000003').assignee, 'a1');
  assert.equal(answer.conversations.find((c: { contact: string }) => c.contact === '919800000009').assignee, null);
  assert.equal((await POST(send({ action: 'releaseMember', assignee: 'a1', by: 'brandbasket:u7' }))).status, 200);
  assert.equal((await body(await GET(get()))).conversations.find((c: { contact: string }) => c.contact === '919800000003').assignee, null);
});

test('a file is uploaded to WhatsApp and sent inside the window, and refused outside it or when it is not a kind WhatsApp takes', async () => {
  const form = (to: string, file: File): Request => {
    const data = new FormData();
    data.set('brand', 'unassigned');
    data.set('to', to);
    data.set('caption', 'Our menu');
    data.set('by', 'brandbasket:u7');
    data.set('file', file);
    return new Request(URL_, { method: 'POST', headers: authed, body: data });
  };
  const picture = new File([new Uint8Array([1, 2, 3])], 'menu.png', { type: 'image/png' });
  const fetchMock = meta();
  try {
    assert.equal((await POST(form('919800000009', picture))).status, 409);
    assert.equal((await POST(form('919800000002', new File(['x'], 'a.exe', { type: 'application/x-msdownload' })))).status, 400);
    assert.equal((await POST(form('919800000002', new File([new Uint8Array(6 * 1024 * 1024)], 'big.pdf', { type: 'application/pdf' })))).status, 413);
    assert.equal(fetchMock.mock.calls.length, 0);
    assert.equal((await POST(form('919800000002', picture))).status, 200);
    const sent = JSON.parse(String((fetchMock.mock.calls[1]?.arguments[1] as RequestInit).body));
    assert.deepEqual([sent.type, sent.image], ['image', { id: '700000000001', caption: 'Our menu' }]);
  } finally {
    fetchMock.mock.restore();
  }
  const kept = (await loadWhatsApp()).file.messages.findLast((m) => m.direction === 'out');
  assert.deepEqual([kept?.type, kept?.text, kept?.media], ['image', '[image] Our menu', { id: '700000000001', mime: 'image/png', name: 'menu.png' }]);
});

test('a person can take a chat over and hand it back, and the list says whether automatic replies are paused', async () => {
  const contact = '919800000002';
  const find = async () => (await body(await GET(get()))).conversations.find((c: { contact: string }) => c.contact === contact);
  assert.equal((await POST(send({ action: 'handBack', contact, by: 'brandbasket:u7' }))).status, 200);
  assert.deepEqual([(await find()).botPaused, (await find()).assignee], [false, null]);
  assert.equal((await POST(send({ action: 'takeOver', contact, by: 'brandbasket:u7' }))).status, 200);
  assert.deepEqual([(await find()).botPaused, (await find()).assignee], [true, 'u7']);
});
