import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

process.env['EDIT_SECRET'] = 'edit-secret';
process.env['CHANNEL_KEY'] = '07'.repeat(32);
process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
delete process.env['WHATSAPP_AUTOMATION'];
delete process.env['WHATSAPP_PHONE_NUMBER_ID'];
delete process.env['WHATSAPP_ACCESS_TOKEN'];
delete process.env['WHATSAPP_WABA_ID'];
delete process.env['WHATSAPP_GRAPH_URL'];

const { POST } = await import('../api/whatsapp-crm.ts');
const { saveClients, saveWhatsAppNumbers, loadWhatsApp } = await import('./store.ts');
const { onIncoming, runAllSequences } = await import('./whatsapp-automation.ts');
const { encrypt } = await import('./crypto.ts');
const { addFailed, sendFailureReason, WhatsAppApiError, EMPTY_WHATSAPP, addSent } = await import('./whatsapp.ts');

let dir = '';
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-failed-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  await saveClients({ clients: [] }, null);
  const key = Buffer.from('07'.repeat(32), 'hex');
  await saveWhatsAppNumbers({ numbers: [{ brand: 'brandbasket', phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('BB-TOKEN', key) }] }, null);
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ok = async (body: Record<string, unknown>): Promise<Record<string, any>> => {
  const answer = await POST(new Request('https://x/api/whatsapp-crm', { method: 'POST', headers: { authorization: 'Bearer edit-secret', 'content-type': 'application/json' }, body: JSON.stringify({ brand: 'brandbasket', ...body }) }));
  assert.equal(answer.status, 200, JSON.stringify(await answer.clone().json()));
  return (await answer.json()) as Record<string, any>;
};

const DENIED = { error: { code: 131005, message: '(#131005) Access denied', type: 'OAuthException', error_data: { messaging_product: 'whatsapp', details: 'There was a problem with the access token or permissions.' } } };
const refuse = (body: unknown = DENIED, status = 403) => mock.method(globalThis, 'fetch', async () => Response.json(body, { status }));

let counter = 0;
const incoming = (from: string, text: string) => ({ id: `in-${++counter}`, from, name: 'Asha Rao', type: 'text', text, at: new Date().toISOString(), phoneNumberId: '111222333' });
const sentTo = async (contact: string) => (await loadWhatsApp()).file.messages.filter((m) => m.contact === contact && m.direction === 'out');

test('the reason kept for a failed send is Meta\'s own words, or says that WhatsApp did not answer', () => {
  assert.equal(sendFailureReason(new WhatsAppApiError('send message', JSON.stringify(DENIED.error))), '(#131005) Access denied: There was a problem with the access token or permissions.');
  assert.equal(sendFailureReason(new WhatsAppApiError('send message', JSON.stringify({ code: 190, message: 'expired' }))), 'The WhatsApp access token has expired or is no longer valid.');
  assert.equal(sendFailureReason(new WhatsAppApiError('send message', 'Meta did not return a message id')), 'Meta did not return a message id');
  assert.equal(sendFailureReason(new TypeError('fetch failed')), 'No answer from WhatsApp, so it may not have been sent.');
  assert.equal(sendFailureReason(new DOMException('timed out', 'TimeoutError')), 'No answer from WhatsApp, so it may not have been sent.');
});

test('the same failure is kept once until the person writes again', () => {
  const failed = (id: string, at: string) => ({ id, direction: 'out' as const, contact: '919800000009', type: 'text', text: 'Hello', at, phoneNumberId: '111222333', status: 'failed' as const, error: 'no' });
  const once = addFailed(EMPTY_WHATSAPP, failed('f1', '2026-01-01T10:00:00.000Z'));
  assert.equal(addFailed(once, failed('f2', '2026-01-01T10:01:00.000Z')).messages.length, 1);
  const wrote = addSent(once, { id: 'in', direction: 'in', contact: '919800000009', type: 'text', text: 'again', at: '2026-01-01T10:02:00.000Z', phoneNumberId: '111222333' });
  assert.equal(addFailed(wrote, failed('f3', '2026-01-01T10:03:00.000Z')).messages.length, 3);
});

test('a welcome reply that Meta refuses is kept in the chat as not delivered, without the token', async () => {
  await ok({ action: 'setDefaultReply', kind: 'welcome', reply: 'Welcome!' });
  await ok({ action: 'setDefaultEnabled', kind: 'welcome', enabled: true });
  const meta = refuse({ error: { ...DENIED.error, message: 'Access denied for BB-TOKEN' } });
  const log = mock.method(console, 'error', () => {});
  try {
    await onIncoming([incoming('919800000001', 'hello')], Date.now());
  } finally {
    meta.mock.restore();
    log.mock.restore();
  }
  const [kept] = await sentTo('919800000001');
  assert.equal(kept?.status, 'failed');
  assert.equal(kept?.text, 'Welcome!');
  assert.match(kept?.error ?? '', /Access denied for \[token\]/);
});

test('a visual flow step that cannot be sent is kept as not delivered', async () => {
  const id = (await ok({ action: 'createFlowGraph', name: 'Order' }))['id'] as string;
  const node = (nodeId: string, type: string, config: Record<string, unknown> = {}) => ({ id: nodeId, type, x: 0, y: 0, config });
  await ok({ action: 'saveFlowGraph', id, name: 'Order', trigger: { type: 'keywords', keywords: ['order'] }, nodes: [node('start', 'start'), node('hi', 'sendText', { text: 'Your order is noted.' })], edges: [{ from: 'start', fromPort: 'next', to: 'hi' }] });
  await ok({ action: 'publishFlowGraph', id });
  const meta = refuse();
  const log = mock.method(console, 'error', () => {});
  try {
    await onIncoming([incoming('919800000002', 'order')], Date.now());
  } finally {
    meta.mock.restore();
    log.mock.restore();
  }
  const [kept] = await sentTo('919800000002');
  assert.deepEqual([kept?.status, kept?.text], ['failed', 'Your order is noted.']);
});

test('a sequence step stopped by an expired token shows once, however often the timer runs', async () => {
  await ok({ action: 'createTemplate', name: 'followup', language: 'en_US', category: 'UTILITY', body: 'Checking in.' });
  const read = async () => (await (await import('./store.ts')).loadWhatsAppCrm('brandbasket')).file;
  const templateId = (await read()).templates[0]!.id;
  const approve = mock.method(globalThis, 'fetch', async (input: string | URL | Request) => Response.json(String(input).includes('message_templates?') ? { data: [{ name: 'followup', language: 'en_US', status: 'APPROVED' }] } : { status: 'PENDING', messages: [{ id: 'wamid.x' }] }));
  try {
    await ok({ action: 'submitTemplate', id: templateId });
    await ok({ action: 'syncTemplates' });
  } finally {
    approve.mock.restore();
  }
  await ok({ action: 'addGroup', name: 'leads' });
  await ok({ action: 'addContact', phone: '919800000003', name: 'Ravi', optIn: 'yes', groups: ['leads'] });
  const sequence = await ok({ action: 'createSequence', name: 'Follow', group: 'leads', steps: [{ delayHours: 0, templateId, params: [] }] });
  await ok({ action: 'setSequenceEnabled', id: sequence['id'], enabled: true });
  const meta = refuse({ error: { code: 190, message: 'expired' } }, 401);
  const log = mock.method(console, 'error', () => {});
  try {
    await runAllSequences(Date.now() + 60_000);
    await runAllSequences(Date.now() + 120_000);
  } finally {
    meta.mock.restore();
    log.mock.restore();
  }
  const kept = await sentTo('919800000003');
  assert.equal(kept.length, 1);
  assert.deepEqual([kept[0]?.status, kept[0]?.error], ['failed', 'The WhatsApp access token has expired or is no longer valid.']);
});
