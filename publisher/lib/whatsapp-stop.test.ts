import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

let dir = '';
process.env['EDIT_SECRET'] = 'edit-secret';
process.env['CRON_SECRET'] = 'cron-secret';
process.env['CHANNEL_KEY'] = '07'.repeat(32);
process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
delete process.env['WHATSAPP_AUTOMATION'];
delete process.env['WHATSAPP_PHONE_NUMBER_ID'];
delete process.env['WHATSAPP_ACCESS_TOKEN'];
delete process.env['WHATSAPP_WABA_ID'];
delete process.env['WHATSAPP_GRAPH_URL'];

const { GET, POST } = await import('../api/whatsapp-crm.ts');
const { saveClients, saveWhatsAppNumbers, loadWhatsAppCrm, saveWhatsAppCrm } = await import('./store.ts');
const { onIncoming } = await import('./whatsapp-automation.ts');
const { MAX_CONTACTS, optWordOf, parseCrmFile } = await import('./whatsapp-crm.ts');
const { encrypt } = await import('./crypto.ts');

const BRAND = 'brandbasket';

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-stop-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  await saveClients({ clients: [] }, null);
  const key = Buffer.from('07'.repeat(32), 'hex');
  await saveWhatsAppNumbers({ numbers: [{ brand: BRAND, phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('BB-TOKEN', key) }] }, null);
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const authed = { authorization: 'Bearer edit-secret' };
const post = (body: Record<string, unknown>): Promise<Response> =>
  POST(new Request('https://x/api/whatsapp-crm', { method: 'POST', headers: { ...authed, 'content-type': 'application/json' }, body: JSON.stringify({ brand: BRAND, ...body }) }));
const ok = async (body: Record<string, unknown>): Promise<Record<string, any>> => {
  const answer = await post(body);
  assert.equal(answer.status, 200, JSON.stringify(await answer.clone().json()));
  return (await answer.json()) as Record<string, any>;
};
const read = async (): Promise<Record<string, any>> => (await (await GET(new Request(`https://x/api/whatsapp-crm?brand=${BRAND}`, { headers: authed }))).json()) as never;
const contactOf = async (phone: string): Promise<Record<string, any>> => (await read())['crm'].contacts.find((c: any) => c.phone === phone);

let sent: Array<{ to: string; text: string }> = [];
let counter = 0;
const fakeMeta = () =>
  mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (body?.to) sent.push({ to: body.to, text: body.text?.body ?? body.interactive?.body?.text ?? `[template ${body.template?.name}]` });
    return Response.json({ messages: [{ id: `wamid.stop-${++counter}` }] });
  });
const sentTo = (to: string): string[] => sent.filter((s) => s.to === to).map((s) => s.text);
const message = (from: string, text: string, type = 'text') => ({ id: `in-${++counter}`, from, name: 'Asha Rao', type, text, at: new Date().toISOString(), phoneNumberId: '111222333' });

/** Sends one message from a person into the automation, with Meta faked. */
async function writes(from: string, text: string, type = 'text'): Promise<void> {
  const meta = fakeMeta();
  try {
    await onIncoming([message(from, text, type)], Date.now());
  } finally {
    meta.mock.restore();
  }
}

const STOPPED_REPLY = 'You will not receive any more marketing messages from us. Reply START to receive them again.';
const STARTED_REPLY = 'You will receive our messages again. Reply STOP to stop them.';

test('only the whole message counts as STOP or START, not a word inside a sentence', () => {
  for (const words of ['stop', 'STOP', ' Stop. ', 'stop!', 'Unsubscribe', 'Stop promotions']) assert.equal(optWordOf(words, 'text'), 'stop', words);
  assert.equal(optWordOf('Start', 'text'), 'start');
  assert.equal(optWordOf('Stop promotions', 'button'), 'stop', "Meta's own button on a marketing template");
  for (const words of ['please do not stop', 'what time do you stop?', 'start my order', 'bus stop', '']) assert.equal(optWordOf(words, 'text'), null, words);
  assert.equal(optWordOf('Stop', 'interactive'), null, "a button the team drew in its own flow keeps the team's meaning");
  assert.equal(optWordOf('stop', 'image'), null);
});

test('STOP opts the person out, confirms it, and no keyword reply or welcome also answers', async () => {
  await ok({ action: 'addContact', phone: '919800000001', name: 'Asha', optIn: 'yes' });
  await ok({ action: 'createFlow', name: 'Stop keyword', keywords: ['stop'], reply: 'KEYWORD REPLY' });
  await ok({ action: 'setFlowEnabled', id: (await read())['crm'].flows[0].id, enabled: true });
  sent = [];
  await writes('919800000001', 'STOP');
  assert.deepEqual(sentTo('919800000001'), [STOPPED_REPLY]);
  assert.equal((await contactOf('919800000001'))['optIn'], 'no');
  assert.ok((await read())['crm'].stopped['919800000001'], 'when they stopped is kept');
  await ok({ action: 'deleteFlow', id: (await read())['crm'].flows[0].id });
});

test('someone who sent STOP cannot be marked as agreed again, by hand or by an import', async () => {
  const id = (await contactOf('919800000001'))['id'];
  const refused = await post({ action: 'setContact', id, optIn: 'yes' });
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { error: string }).error, /sent STOP/);
  await ok({ action: 'addContact', phone: '919800000001', optIn: 'yes' });
  await ok({ action: 'importContacts', text: '919800000001, Asha', group: 'buyers', optIn: 'yes' });
  assert.equal((await contactOf('919800000001'))['optIn'], 'no');
  assert.deepEqual((await contactOf('919800000001'))['groups'], ['buyers'], 'groups and names can still be changed');
  await ok({ action: 'setContact', id, name: 'Asha R' });

  await ok({ action: 'deleteContact', id });
  await ok({ action: 'addContact', phone: '919800000001', optIn: 'yes' });
  assert.equal((await contactOf('919800000001'))['optIn'], 'no', 'deleting and adding again does not undo STOP');
});

test('START brings the person back and says so; without an earlier STOP it is an ordinary message', async () => {
  sent = [];
  await writes('919800000001', 'start');
  assert.deepEqual(sentTo('919800000001'), [STARTED_REPLY]);
  assert.equal((await contactOf('919800000001'))['optIn'], 'yes');
  assert.equal((await read())['crm'].stopped?.['919800000001'], undefined);

  await ok({ action: 'createFlow', name: 'Start keyword', keywords: ['start'], reply: 'LET US BEGIN' });
  await ok({ action: 'setFlowEnabled', id: (await read())['crm'].flows[0].id, enabled: true });
  sent = [];
  await writes('919800000002', 'start');
  assert.deepEqual(sentTo('919800000002'), ['LET US BEGIN']);
  assert.equal((await contactOf('919800000002'))['optIn'], 'unknown');
  await ok({ action: 'deleteFlow', id: (await read())['crm'].flows[0].id });
});

test('STOP ends the visual flow the person is in, even while it waits for an answer', async () => {
  const id = (await ok({ action: 'createFlowGraph', name: 'Ask' }))['id'] as string;
  const nodes = [
    { id: 'start', type: 'start', x: 0, y: 0, config: {} },
    { id: 'ask', type: 'askText', x: 200, y: 0, config: { question: 'What is your name?', variable: 'name', retryText: '' } },
    { id: 'hi', type: 'sendText', x: 400, y: 0, config: { text: 'Hi {{name}}' } },
  ];
  const edges = [{ from: 'start', fromPort: 'next', to: 'ask' }, { from: 'ask', fromPort: 'success', to: 'hi' }];
  await ok({ action: 'saveFlowGraph', id, name: 'Ask', trigger: { type: 'keywords', keywords: ['order'] }, nodes, edges });
  await ok({ action: 'publishFlowGraph', id });
  sent = [];
  await writes('919800000003', 'order');
  await writes('919800000003', 'stop');
  assert.deepEqual(sentTo('919800000003'), ['What is your name?', STOPPED_REPLY]);
  assert.equal((await read())['flowSessions'][id], undefined);
  await writes('919800000003', 'Ravi');
  assert.equal(sentTo('919800000003').length, 2, 'the question is not answered any more');
  await ok({ action: 'unpublishFlowGraph', id });
  await ok({ action: 'deleteFlowGraph', id });
});

test('STOP finishes the sequences the person is in, so nothing resumes after START', async () => {
  await ok({ action: 'addContact', phone: '919800000004', optIn: 'yes', groups: ['leads'] });
  const current = await loadWhatsAppCrm(BRAND);
  const now = new Date().toISOString();
  const contactId = current.file.contacts.find((c) => c.phone === '919800000004')!.id;
  await saveWhatsAppCrm(
    BRAND,
    {
      ...current.file,
      sequences: [{ id: 'seq-1', name: 'Follow up', enabled: true, group: 'leads', steps: [{ delayHours: 1, templateId: 't', params: [] }, { delayHours: 1, templateId: 't', params: [] }] }],
      enrollments: [{ contactId, sequenceId: 'seq-1', step: 0, nextAt: now }],
    },
    current.etag,
  );
  await writes('919800000004', 'Unsubscribe');
  assert.equal((await loadWhatsAppCrm(BRAND)).file.enrollments[0]?.step, 2, 'past the last step');
});

test('STOP is recorded even while automatic sending is switched off, without a reply', async () => {
  await ok({ action: 'addContact', phone: '919800000005', optIn: 'yes' });
  process.env['WHATSAPP_AUTOMATION'] = 'false';
  sent = [];
  try {
    await writes('919800000005', 'stop');
  } finally {
    delete process.env['WHATSAPP_AUTOMATION'];
  }
  assert.deepEqual(sentTo('919800000005'), []);
  assert.equal((await contactOf('919800000005'))['optIn'], 'no');
});

test('the list of people who stopped is read back strictly', () => {
  const read = parseCrmFile({ contacts: [], stopped: { '919800000001': '2026-12-08T10:00:00.000Z', abc: '2026-12-08T10:00:00.000Z', '919800000002': 'never' } });
  assert.deepEqual(read.stopped, { '919800000001': '2026-12-08T10:00:00.000Z' });
  assert.equal(parseCrmFile({ contacts: [] }).stopped, undefined);
});

test('STOP is recorded even when the contact list is full and the sender is not on it', async () => {
  const current = await loadWhatsAppCrm(BRAND);
  const createdAt = new Date().toISOString();
  const full = Array.from({ length: MAX_CONTACTS }, (_, i) => ({ id: `c${i}`, phone: String(910000000000 + i), groups: [], optIn: 'unknown' as const, source: 'import' as const, createdAt }));
  await saveWhatsAppCrm(BRAND, { ...current.file, contacts: full, enrollments: [] }, current.etag);
  sent = [];
  await writes('919800000009', 'stop');
  assert.deepEqual(sentTo('919800000009'), [STOPPED_REPLY]);
  assert.ok((await loadWhatsAppCrm(BRAND)).file.stopped?.['919800000009']);
});

test('the chosen word hands the chat to the team and silences automatic replies, and an ad message marks the new person', async () => {
  const { POST: chat } = await import('../api/whatsapp.ts');
  const { loadWhatsAppTeam } = await import('./store.ts');
  const phone = '919833300011';
  // Earlier tests fill the contact list to its limit, so this one starts from an empty book.
  const kept = await loadWhatsAppCrm(BRAND);
  await saveWhatsAppCrm(BRAND, parseCrmFile({}), kept.etag);
  await ok({ action: 'setDefaultReply', kind: 'welcome', enabled: true, reply: 'Hello from the shop' });
  const saved = await chat(new Request('https://x/api/whatsapp', { method: 'POST', headers: { ...authed, 'content-type': 'application/json' }, body: JSON.stringify({ brand: BRAND, action: 'setInboxSettings', humanWord: 'Agent' }) }));
  assert.equal(saved.status, 200);
  const fetchMock = fakeMeta();
  try {
    await onIncoming([{ ...message(phone, 'agent'), fromAd: true }], Date.now());
  } finally {
    fetchMock.mock.restore();
  }
  assert.deepEqual(sentTo(phone), []);
  assert.ok((await loadWhatsAppTeam(BRAND)).file.chats[phone]?.askedHumanAt);
  assert.equal((await contactOf(phone))['source'], 'ad');
});
