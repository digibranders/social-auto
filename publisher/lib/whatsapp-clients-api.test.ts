import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

const EDIT = 'edit-secret';
let dir = '';

process.env['EDIT_SECRET'] = EDIT;
process.env['CHANNEL_KEY'] = '07'.repeat(32);
process.env['WHATSAPP_PHONE_NUMBER_ID'] = '1234567890';
process.env['WHATSAPP_ACCESS_TOKEN'] = 'SERVER-TOKEN';
process.env['WHATSAPP_WEBHOOK_VERIFY_TOKEN'] = 'verify-me';
process.env['WHATSAPP_APP_SECRET'] = 'app-secret';
delete process.env['WHATSAPP_GRAPH_URL'];

const { GET, POST } = await import('../api/whatsapp.ts');
const { saveClients, saveWhatsApp, loadWhatsAppNumbers } = await import('./store.ts');

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-clients-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  await saveClients({ clients: [{ brand: 'fynix', createdAt: '2026-12-01T00:00:00.000Z' }] }, null);
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const authed = { authorization: `Bearer ${EDIT}` };
const get = (query: string): Request => new Request(`https://social.example/api/whatsapp${query}`, { headers: authed });
const post = (body: unknown): Request => new Request('https://social.example/api/whatsapp', { method: 'POST', headers: { ...authed, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const hoursAgo = (n: number): string => new Date(Date.now() - n * 3600_000).toISOString();

type View = {
  brand: string;
  clients: { brand: string; phoneNumberId: string | null; conversations: number }[];
  unassigned: number;
  clientNumber: { source: string } | null;
  conversations: { contact: string; status: string; assignee: string | null }[];
  quickReplies: { title: string }[];
  leads: { ref: string }[];
  setup: { send: boolean };
};
const view = async (brand: string): Promise<View> => (await (await GET(get(`?brand=${brand}`))).json()) as View;

test('numbers are given to clients, and a client that does not exist is refused', async () => {
  assert.equal((await POST(post({ action: 'setNumber', brand: 'ghost', phoneNumberId: '555000111' }))).status, 400);
  assert.equal((await POST(post({ action: 'setNumber', brand: 'unassigned', phoneNumberId: '555000111' }))).status, 400);
  assert.equal((await POST(post({ action: 'setNumber', brand: 'fynix', phoneNumberId: '555000111', token: 'FYNIX-TOKEN' }))).status, 200);
  assert.equal((await POST(post({ action: 'setNumber', brand: 'brandbasket', phoneNumberId: '1234567890' }))).status, 200);
  assert.equal((await POST(post({ action: 'setNumber', brand: 'brandbasket', phoneNumberId: '555000111' }))).status, 409);
  const stored = JSON.stringify((await loadWhatsAppNumbers()).file);
  assert.equal(stored.includes('FYNIX-TOKEN'), false);
  const body = await (await GET(get('?brand=fynix'))).text();
  assert.equal(body.includes('FYNIX-TOKEN'), false);
  assert.equal(body.includes('SERVER-TOKEN'), false);
  assert.equal((await view('fynix')).clientNumber?.source, 'saved');
  assert.equal((await view('brandbasket')).clientNumber?.source, 'server');
});

test('conversations, campaign codes and the window are each client\'s own', async () => {
  const msg = (id: string, contact: string, phoneNumberId: string, extra = {}) => ({ id, direction: 'in' as const, contact, type: 'text' as const, text: id, at: hoursAgo(1), phoneNumberId, ...extra });
  await saveWhatsApp(
    { messages: [msg('f1', '919800000001', '555000111', { ref: 'FYX' }), msg('b1', '919800000002', '1234567890', { ref: 'BBX' }), msg('x1', '919800000003', '777000999')] },
    null,
  );
  const fynix = await view('fynix');
  assert.deepEqual(fynix.conversations.map((c) => c.contact), ['919800000001']);
  assert.deepEqual(fynix.leads.map((l) => l.ref), ['FYX']);
  const bb = await view('brandbasket');
  assert.deepEqual(bb.conversations.map((c) => c.contact), ['919800000002']);
  assert.deepEqual(bb.leads.map((l) => l.ref), ['BBX']);
  const loose = await view('unassigned');
  assert.deepEqual(loose.conversations.map((c) => c.contact), ['919800000003']);
  assert.equal(fynix.unassigned, 1);
  assert.deepEqual(fynix.clients.map((c) => [c.brand, c.phoneNumberId, c.conversations]), [['brandbasket', '1234567890', 1], ['fynix', '555000111', 1]]);
});

test('a reply goes from the client\'s own number with its own token, and a client cannot reply to another client\'s customer', async () => {
  const fetchMock = mock.method(globalThis, 'fetch', async () => Response.json({ messages: [{ id: 'wamid.fynix-1' }] }));
  try {
    const sent = await POST(post({ brand: 'fynix', to: '919800000001', text: 'Hello from Fynix' }));
    assert.equal(sent.status, 200);
    const [url, init] = fetchMock.mock.calls[0]?.arguments as unknown as [string, RequestInit];
    assert.equal(url, 'https://graph.facebook.com/v23.0/555000111/messages');
    assert.equal((init.headers as Record<string, string>)['Authorization'], 'Bearer FYNIX-TOKEN');
    const other = await POST(post({ brand: 'fynix', to: '919800000002', text: 'Wrong client' }));
    assert.equal(other.status, 409);
    assert.equal(fetchMock.mock.calls.length, 1);
  } finally {
    fetchMock.mock.restore();
  }
  assert.equal((await view('fynix')).conversations.length, 1);
  assert.equal((await view('brandbasket')).conversations.length, 1);
});

test('assignments and saved replies are kept apart for each client', async () => {
  assert.equal((await POST(post({ brand: 'fynix', action: 'assign', contact: '919800000001', assignee: 'Priya', by: 'Steve' }))).status, 200);
  assert.equal((await view('fynix')).conversations[0]?.assignee, 'Priya');
  assert.equal((await view('brandbasket')).conversations[0]?.assignee, null);
  assert.equal((await POST(post({ brand: 'brandbasket', action: 'assign', contact: '919800000001', assignee: 'Priya', by: 'Steve' }))).status, 404);
  assert.equal((await POST(post({ brand: 'fynix', action: 'saveReply', title: 'Hours', text: '10 to 8' }))).status, 200);
  assert.deepEqual((await view('fynix')).quickReplies.map((r) => r.title), ['Hours']);
  assert.deepEqual((await view('brandbasket')).quickReplies, []);
  assert.equal((await POST(post({ brand: 'brandbasket', action: 'saveReply', title: 'Hours', text: 'Different' }))).status, 200);
});

test('a client with no number cannot send, and removing a number sends its history to unassigned', async () => {
  assert.equal((await POST(post({ action: 'removeNumber', brand: 'fynix' }))).status, 200);
  assert.equal((await POST(post({ action: 'removeNumber', brand: 'fynix' }))).status, 404);
  assert.equal((await view('fynix')).setup.send, false);
  assert.equal((await POST(post({ brand: 'fynix', to: '919800000001', text: 'hi' }))).status, 503);
  assert.equal((await view('unassigned')).conversations.some((c) => c.contact === '919800000001'), true);
});

test('an unknown or malformed client name is refused everywhere', async () => {
  assert.equal((await GET(get('?brand=ghost'))).status, 400);
  assert.equal((await GET(get('?brand=Bad%20Name'))).status, 400);
  assert.equal((await POST(post({ brand: 'ghost', to: '919800000001', text: 'hi' }))).status, 400);
});

test('saving a token needs the server\'s encryption key, and a number without a token does not', async () => {
  const key = process.env['CHANNEL_KEY'];
  delete process.env['CHANNEL_KEY'];
  try {
    assert.equal((await POST(post({ action: 'setNumber', brand: 'fynix', phoneNumberId: '555000222', token: 'T' }))).status, 503);
    assert.equal((await POST(post({ action: 'setNumber', brand: 'fynix', phoneNumberId: '555000222' }))).status, 200);
  } finally {
    process.env['CHANNEL_KEY'] = key;
  }
});
