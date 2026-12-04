import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { WhatsAppMessage } from './whatsapp.ts';

const SECRET = 'a-test-app-secret';
let dir = '';

process.env['WHATSAPP_APP_SECRET'] = SECRET;
process.env['WHATSAPP_WEBHOOK_VERIFY_TOKEN'] = 'verify-me';
delete process.env['FACEBOOK_APP_SECRET'];

const { GET, POST } = await import('../api/webhooks/whatsapp.ts');
const { loadWhatsApp, saveWhatsApp } = await import('./store.ts');

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-webhook-'));
  process.env['LOCAL_STORE_DIR'] = dir;
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const sign = (body: string, secret = SECRET): string => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

const payload = (value: Record<string, unknown>): string =>
  JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ id: 'waba-1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550000000', phone_number_id: 'pn-1' }, ...value } }] }],
  });

const inbound = (id: string, body: string): Record<string, unknown> => ({ from: '919800000001', id, timestamp: '1796378400', type: 'text', text: { body } });

const post = (body: string, headers: Record<string, string> = { 'x-hub-signature-256': sign(body) }): Request =>
  new Request('https://social.example/api/webhooks/whatsapp', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });

test('Meta\'s check is answered with its challenge only for the right token', async () => {
  const check = (query: string): Request => new Request(`https://social.example/api/webhooks/whatsapp?${query}`);
  const ok = await GET(check('hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=12345'));
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '12345');
  assert.equal((await GET(check('hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345'))).status, 403);
  assert.equal((await GET(check('hub.mode=subscribe&hub.challenge=12345'))).status, 403);
  assert.equal((await GET(check('hub.mode=unsubscribe&hub.verify_token=verify-me&hub.challenge=12345'))).status, 403);
  const saved = process.env['WHATSAPP_WEBHOOK_VERIFY_TOKEN'];
  delete process.env['WHATSAPP_WEBHOOK_VERIFY_TOKEN'];
  try {
    assert.equal((await GET(check('hub.mode=subscribe&hub.verify_token=&hub.challenge=12345'))).status, 403);
  } finally {
    process.env['WHATSAPP_WEBHOOK_VERIFY_TOKEN'] = saved;
  }
});

test('a post without a valid signature is refused and keeps nothing', async () => {
  const body = payload({ messages: [inbound('wamid.unsigned', 'hello')] });
  assert.equal((await POST(post(body, {}))).status, 401);
  assert.equal((await POST(post(body, { 'x-hub-signature-256': sign(body, 'another-secret') }))).status, 401);
  assert.equal((await POST(post(body, { 'x-hub-signature-256': 'sha256=zz' }))).status, 401);
  assert.deepEqual((await loadWhatsApp()).file.messages, []);
});

test('without an app secret the endpoint says so instead of accepting anything', async () => {
  const saved = process.env['WHATSAPP_APP_SECRET'];
  delete process.env['WHATSAPP_APP_SECRET'];
  try {
    assert.equal((await POST(post(payload({ messages: [inbound('wamid.x', 'hi')] })))).status, 503);
  } finally {
    process.env['WHATSAPP_APP_SECRET'] = saved;
  }
});

test('a signed message is kept, a repeat of the same post changes nothing, and the campaign code is noted', async () => {
  const body = payload({ contacts: [{ profile: { name: 'Asha' }, wa_id: '919800000001' }], messages: [inbound('wamid.first', 'Hi! ref:SPRING1')] });
  const first = await POST(post(body));
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, processed: 1 });
  const kept = (await loadWhatsApp()).file.messages;
  assert.equal(kept.length, 1);
  assert.equal(kept[0]?.ref, 'SPRING1');
  assert.equal(kept[0]?.contactName, 'Asha');

  const again = await POST(post(body));
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { ok: true, processed: 0, duplicate: true });
  assert.equal((await loadWhatsApp()).file.messages.length, 1);
});

test('a delivery update moves the message we sent forward', async () => {
  const sent: WhatsAppMessage = { id: 'wamid.ours', direction: 'out', contact: '919800000001', type: 'text', text: 'Reply', at: '2026-12-04T09:00:00.000Z', phoneNumberId: 'pn-1', status: 'sent' };
  const current = await loadWhatsApp();
  await saveWhatsApp({ messages: [...current.file.messages, sent] }, current.etag);
  const body = payload({ statuses: [{ id: 'wamid.ours', status: 'read', timestamp: '1796378500', recipient_id: '919800000001' }] });
  assert.equal((await POST(post(body))).status, 200);
  assert.equal((await loadWhatsApp()).file.messages.find((m) => m.id === 'wamid.ours')?.status, 'read');
});

test('a post that holds nothing to keep is accepted and keeps nothing', async () => {
  const before = (await loadWhatsApp()).file.messages.length;
  const other = JSON.stringify({ object: 'instagram', entry: [] });
  assert.equal((await POST(post(other))).status, 200);
  assert.equal((await POST(post(payload({})))).status, 200);
  assert.equal((await loadWhatsApp()).file.messages.length, before);
});

test('a signed body that is not JSON is refused, and an oversized one is too', async () => {
  const text = 'not json at all';
  assert.equal((await POST(post(text))).status, 400);
  const big = payload({ messages: [inbound('wamid.big', 'x'.repeat(300 * 1024))] });
  assert.equal((await POST(post(big))).status, 413);
});

test('posts arriving together are all kept, none lost to another', async () => {
  const wanted = Array.from({ length: 8 }, (_, i) => `wamid.race-${i}`);
  const answers = await Promise.all(wanted.map((id, i) => POST(post(payload({ messages: [{ ...inbound(id, `message ${i}`), from: `91980000010${i}` }] })))));
  assert.deepEqual(answers.map((a) => a.status), wanted.map(() => 200));
  const ids = new Set((await loadWhatsApp()).file.messages.map((m) => m.id));
  for (const id of wanted) assert.ok(ids.has(id), `${id} was lost`);
});

test('when the messages cannot be kept the answer is 500, so Meta sends the post again', async () => {
  const blocker = join(dir, 'blocker');
  await writeFile(blocker, 'a file where a folder is needed');
  const saved = process.env['LOCAL_STORE_DIR'];
  process.env['LOCAL_STORE_DIR'] = join(blocker, 'store');
  try {
    assert.equal((await POST(post(payload({ messages: [inbound('wamid.lost', 'hello')] })))).status, 500);
  } finally {
    process.env['LOCAL_STORE_DIR'] = saved;
  }
});
