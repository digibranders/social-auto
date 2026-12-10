import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

const EDIT = 'edit-secret';
let dir = '';

process.env['EDIT_SECRET'] = EDIT;
process.env['WHATSAPP_PHONE_NUMBER_ID'] = '1234567890';
process.env['WHATSAPP_ACCESS_TOKEN'] = 'SECRET-TOKEN';
process.env['WHATSAPP_WEBHOOK_VERIFY_TOKEN'] = 'verify-me';
process.env['WHATSAPP_APP_SECRET'] = 'app-secret';
delete process.env['WHATSAPP_GRAPH_URL'];

const { GET, POST } = await import('../api/whatsapp.ts');
const { loadWhatsApp, saveWhatsApp } = await import('./store.ts');

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-api-'));
  process.env['LOCAL_STORE_DIR'] = dir;
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const authed = { authorization: `Bearer ${EDIT}` };
const get = (query = '', headers: Record<string, string> = authed): Request => new Request(`https://social.example/api/whatsapp${query}`, { headers });
const send = (body: unknown, headers: Record<string, string> = authed): Request =>
  new Request('https://social.example/api/whatsapp', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });

const hoursAgo = (n: number): string => new Date(Date.now() - n * 60 * 60 * 1000).toISOString();

test('the endpoints answer only the dashboard server', async () => {
  assert.equal((await GET(get('', {}))).status, 401);
  assert.equal((await GET(get('', { authorization: 'Bearer wrong' }))).status, 401);
  assert.equal((await POST(send({ to: '919800000001', text: 'hi' }, {}))).status, 401);
});

test('an empty start shows what is set up by name only, and no conversations', async () => {
  const answer = await GET(get());
  assert.equal(answer.status, 200);
  const body = (await answer.json()) as Record<string, unknown>;
  assert.deepEqual(body['setup'], { send: true, webhook: true, waba: false });
  assert.deepEqual(body['conversations'], []);
  assert.deepEqual(body['messages'], []);
  assert.deepEqual(body['leads'], []);
  assert.equal(body['number'], null);
  assert.equal(JSON.stringify(body).includes('SECRET-TOKEN'), false);
});

test('a reply outside the customer\'s 24 hours is refused and nothing is sent', async () => {
  await saveWhatsApp({ messages: [{ id: 'in-old', direction: 'in', contact: '919800000001', type: 'text', text: 'hi', at: hoursAgo(30), phoneNumberId: '1234567890' }] }, null);
  const fetchMock = mock.method(globalThis, 'fetch', async () => Response.json({ messages: [{ id: 'wamid.never' }] }));
  try {
    const answer = await POST(send({ to: '919800000001', text: 'Hello again' }));
    assert.equal(answer.status, 409);
    assert.equal(((await answer.json()) as Record<string, unknown>)['code'], 'WINDOW_CLOSED');
    const stranger = await POST(send({ to: '919800000077', text: 'Hello' }));
    assert.equal(stranger.status, 409);
    assert.equal(fetchMock.mock.calls.length, 0);
  } finally {
    fetchMock.mock.restore();
  }
});

test('a reply inside the window is sent, kept as ours, and shown in the conversation', async () => {
  const current = await loadWhatsApp();
  await saveWhatsApp({ messages: [...current.file.messages, { id: 'in-fresh', direction: 'in', contact: '919800000002', type: 'text', text: 'Hello! ref:SPRING1', at: hoursAgo(1), phoneNumberId: '1234567890', contactName: 'Asha', ref: 'SPRING1' }] }, current.etag);
  const fetchMock = mock.method(globalThis, 'fetch', async () => Response.json({ messages: [{ id: 'wamid.reply-1' }] }));
  try {
    const answer = await POST(send({ to: '919800000002', text: '  Thanks for writing!  ' }));
    assert.equal(answer.status, 200);
    assert.deepEqual(await answer.json(), { ok: true, id: 'wamid.reply-1' });
    const [url, init] = fetchMock.mock.calls[0]?.arguments as unknown as [string, RequestInit];
    assert.equal(url, 'https://graph.facebook.com/v23.0/1234567890/messages');
    assert.equal(JSON.parse(String(init.body)).text.body, 'Thanks for writing!');
  } finally {
    fetchMock.mock.restore();
  }
  const kept = (await loadWhatsApp()).file.messages.find((m) => m.id === 'wamid.reply-1');
  assert.equal(kept?.direction, 'out');
  assert.equal(kept?.status, 'sent');
  assert.equal(kept?.contact, '919800000002');

  const body = (await (await GET(get())).json()) as { conversations: { contact: string; name: string | null; windowOpen: boolean }[]; leads: { ref: string; people: number }[] };
  const asha = body.conversations.find((c) => c.contact === '919800000002');
  assert.equal(asha?.name, 'Asha');
  assert.equal(asha?.windowOpen, true);
  assert.deepEqual(body.leads.map((l) => [l.ref, l.people]), [['SPRING1', 1]]);
});

test('bad input is turned away with a plain reason', async () => {
  const fetchMock = mock.method(globalThis, 'fetch', async () => Response.json({}));
  try {
    assert.equal((await POST(send({ to: '+919800000002', text: 'hi' }))).status, 400);
    assert.equal((await POST(send({ to: '919800000002', text: '   ' }))).status, 400);
    assert.equal((await POST(send({ to: '919800000002', text: 'x'.repeat(5000) }))).status, 400);
    assert.equal((await POST(send({ text: 'hi' }))).status, 400);
    assert.equal((await POST(new Request('https://social.example/api/whatsapp', { method: 'POST', headers: { ...authed, 'content-type': 'application/json' }, body: 'not json' }))).status, 400);
    assert.equal(fetchMock.mock.calls.length, 0);
  } finally {
    fetchMock.mock.restore();
  }
});

test('when Meta refuses the message, the answer is plain with no token in it, and nothing is kept; an expired token says so', async () => {
  const before = (await loadWhatsApp()).file.messages.length;
  const refused = mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'Invalid parameter SECRET-TOKEN', code: 100 } }, { status: 400 }));
  try {
    const answer = await POST(send({ to: '919800000002', text: 'Another reply' }));
    assert.equal(answer.status, 502);
    assert.equal(JSON.stringify(await answer.json()).includes('SECRET-TOKEN'), false);
  } finally {
    refused.mock.restore();
  }
  const expired = mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'Invalid token SECRET-TOKEN', code: 190 } }, { status: 401 }));
  try {
    const answer = await POST(send({ to: '919800000002', text: 'Another reply' }));
    assert.equal(answer.status, 409, 'not a 502, which Cloudflare would replace with its own page');
    const text = JSON.stringify(await answer.json());
    assert.match(text, /access token has expired/i);
    assert.equal(text.includes('SECRET-TOKEN'), false);
  } finally {
    expired.mock.restore();
  }
  assert.equal((await loadWhatsApp()).file.messages.length, before);
});

test('asking for a check reads the number from Meta, and a refusal shows a plain message instead of the detail', async () => {
  const good = mock.method(globalThis, 'fetch', async () => Response.json({ display_phone_number: '+1 555-000-0000', verified_name: 'Test Number', quality_rating: 'GREEN', status: 'CONNECTED' }));
  try {
    const body = (await (await GET(get('?check=1'))).json()) as { number: Record<string, string> | null };
    assert.equal(body.number?.['verifiedName'], 'Test Number');
    assert.equal(body.number?.['status'], 'CONNECTED');
  } finally {
    good.mock.restore();
  }
  const bad = mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'Invalid token SECRET-TOKEN' } }, { status: 401 }));
  try {
    const body = (await (await GET(get('?check=1'))).json()) as { number: unknown; numberError: string | null };
    assert.equal(body.number, null);
    assert.match(body.numberError ?? '', /Check the access token/);
    assert.equal(JSON.stringify(body).includes('SECRET-TOKEN'), false);
  } finally {
    bad.mock.restore();
  }
});

test('without the number and token on the server, a reply says WhatsApp is not set up', async () => {
  const id = process.env['WHATSAPP_PHONE_NUMBER_ID'];
  delete process.env['WHATSAPP_PHONE_NUMBER_ID'];
  try {
    assert.equal((await POST(send({ to: '919800000002', text: 'hi' }))).status, 503);
    const body = (await (await GET(get())).json()) as { setup: { send: boolean } };
    assert.equal(body.setup.send, false);
  } finally {
    process.env['WHATSAPP_PHONE_NUMBER_ID'] = id;
  }
});

type Chat = { contact: string; status: string; assignee: string | null };
const chats = async (): Promise<Chat[]> => ((await (await GET(get())).json()) as { conversations: Chat[] }).conversations;
const chatOf = async (contact: string): Promise<Chat | undefined> => (await chats()).find((c) => c.contact === contact);

test('a conversation can be assigned, resolved and reopened by a named person, and each shows on the list', async () => {
  const contact = '919800000002';
  assert.deepEqual([(await chatOf(contact))?.status, (await chatOf(contact))?.assignee], ['open', null]);

  assert.equal((await POST(send({ action: 'assign', contact, assignee: 'Priya', by: 'Steve' }))).status, 200);
  assert.equal((await chatOf(contact))?.assignee, 'Priya');

  assert.equal((await POST(send({ action: 'resolve', contact, by: 'Priya' }))).status, 200);
  assert.deepEqual([(await chatOf(contact))?.status, (await chatOf(contact))?.assignee], ['resolved', 'Priya']);

  assert.equal((await POST(send({ action: 'reopen', contact, by: 'Steve' }))).status, 200);
  assert.equal((await chatOf(contact))?.status, 'open');

  assert.equal((await POST(send({ action: 'assign', contact, assignee: null, by: 'Steve' }))).status, 200);
  assert.equal((await chatOf(contact))?.assignee, null);
});

test('a resolved conversation reopens by itself when the customer writes again', async () => {
  const contact = '919800000002';
  assert.equal((await POST(send({ action: 'resolve', contact, by: 'Steve' }))).status, 200);
  assert.equal((await chatOf(contact))?.status, 'resolved');
  const current = await loadWhatsApp();
  await saveWhatsApp({ messages: [...current.file.messages, { id: 'in-again', direction: 'in', contact, type: 'text', text: 'One more question', at: new Date(Date.now() + 5_000).toISOString(), phoneNumberId: '1234567890' }] }, current.etag);
  assert.equal((await chatOf(contact))?.status, 'open');
});

test('a change to a conversation that does not exist, with no name, or of an unknown kind is refused with a reason', async () => {
  const missing = await POST(send({ action: 'resolve', contact: '919811111111', by: 'Steve' }));
  assert.equal(missing.status, 404);
  assert.match(((await missing.json()) as { error: string }).error, /no such conversation/);
  const noName = await POST(send({ action: 'resolve', contact: '919800000002', by: '' }));
  assert.equal(noName.status, 400);
  assert.match(((await noName.json()) as { error: string }).error, /who you are/);
  assert.equal((await POST(send({ action: 'resolve', contact: 'bad contact!', by: 'Steve' }))).status, 404);
  assert.equal((await POST(send({ action: 'explode', contact: '919800000002', by: 'Steve' }))).status, 400);
  assert.equal((await POST(send({ action: 'assign', contact: '919800000002', assignee: 'x'.repeat(65), by: 'Steve' }))).status, 400);
});

test('nothing in a team change is sent to a customer, and it needs the dashboard server\'s secret like everything else', async () => {
  const fetchMock = mock.method(globalThis, 'fetch', async () => Response.json({}));
  try {
    assert.equal((await POST(send({ action: 'resolve', contact: '919800000002', by: 'Steve' }))).status, 200);
    assert.equal((await POST(send({ action: 'resolve', contact: '919800000002', by: 'Steve' }, {}))).status, 401);
    assert.equal(fetchMock.mock.calls.length, 0);
  } finally {
    fetchMock.mock.restore();
  }
});

test('saved replies are listed with the conversations, added, refused when repeated, and deleted', async () => {
  const added = await POST(send({ action: 'saveReply', title: 'Opening hours', text: 'We are open every day, 10 to 8.' }));
  assert.equal(added.status, 200);
  const reply = ((await added.json()) as { reply: { id: string; title: string } }).reply;
  assert.equal(reply.title, 'Opening hours');

  const listed = (await (await GET(get())).json()) as { quickReplies: { id: string; title: string; text: string }[] };
  assert.deepEqual(listed.quickReplies.map((r) => r.title), ['Opening hours']);

  assert.equal((await POST(send({ action: 'saveReply', title: 'opening hours', text: 'again' }))).status, 409);
  assert.equal((await POST(send({ action: 'saveReply', title: '', text: 'x' }))).status, 400);
  assert.equal((await POST(send({ action: 'deleteReply', id: 'nope' }))).status, 404);
  assert.equal((await POST(send({ action: 'deleteReply', id: reply.id }))).status, 200);
  assert.deepEqual(((await (await GET(get())).json()) as { quickReplies: unknown[] }).quickReplies, []);
});

test('changes made together to the team file are all kept', async () => {
  const replies = Array.from({ length: 6 }, (_, i) => `Together ${i}`);
  const answers = await Promise.all(replies.map((title) => POST(send({ action: 'saveReply', title, text: `Words for ${title}` }))));
  assert.deepEqual(answers.map((a) => a.status), replies.map(() => 200));
  const kept = ((await (await GET(get())).json()) as { quickReplies: { title: string }[] }).quickReplies.map((r) => r.title);
  for (const title of replies) assert.ok(kept.includes(title), `${title} was lost`);
});
