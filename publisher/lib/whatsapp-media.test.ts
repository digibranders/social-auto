import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

let dir = '';
process.env['EDIT_SECRET'] = 'edit-secret';
process.env['CHANNEL_KEY'] = '07'.repeat(32);
delete process.env['WHATSAPP_PHONE_NUMBER_ID'];
delete process.env['WHATSAPP_ACCESS_TOKEN'];
delete process.env['WHATSAPP_GRAPH_URL'];

const { GET } = await import('../api/whatsapp-media.ts');
const { saveWhatsApp, saveWhatsAppNumbers, loadWhatsApp } = await import('./store.ts');
const { applyEvents, parseWhatsAppFile, parseWhatsAppWebhook } = await import('./whatsapp.ts');
const { encrypt } = await import('./crypto.ts');

const webhook = (message: Record<string, unknown>) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '111222333' }, messages: [{ from: '919800000001', timestamp: '1796378400', ...message }] } }] }],
});
const read = (message: Record<string, unknown>) => parseWhatsAppWebhook(webhook(message), Date.now()).messages[0]!;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-media-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  const key = Buffer.from('07'.repeat(32), 'hex');
  await saveWhatsAppNumbers({ numbers: [{ brand: 'brandbasket', phoneNumberId: '111222333', token: encrypt('BB-TOKEN', key) }, { brand: 'oyechats', phoneNumberId: '444555666', token: encrypt('OC-TOKEN', key) }] }, null);
  const events = [
    { id: 'wamid.photo=', type: 'image', image: { id: '1001', mime_type: 'image/jpeg', caption: 'The broken part' } },
    { id: 'wamid.voice', type: 'audio', audio: { id: '1002', mime_type: 'audio/ogg; codecs=opus', voice: true } },
    { id: 'wamid.page', type: 'document', document: { id: '1003', mime_type: 'text/html', filename: 'invoice "final".html' } },
    { id: 'wamid.words', type: 'text', text: { body: 'hello' } },
  ].map(read);
  const current = await loadWhatsApp();
  await saveWhatsApp(applyEvents(current.file, { messages: events, statuses: [] }).file, current.etag);
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

type Seen = { url: string; auth: string | null };
let seen: Seen[] = [];
/** Meta: the media id answers with a short-lived address, and the address answers with the file. */
function fakeMeta(options: { url?: string; size?: number; mime?: string; bytes?: string; status?: number; code?: number } = {}) {
  seen = [];
  return mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, auth: new Headers(init?.headers).get('authorization') });
    if (url.startsWith('https://graph.facebook.com/')) {
      if (options.status) return Response.json({ error: { code: options.code ?? 100, message: 'nope' } }, { status: options.status });
      return Response.json({ url: options.url ?? 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1', mime_type: options.mime ?? 'image/jpeg', file_size: options.size ?? 5 });
    }
    return new Response(options.bytes ?? 'BYTES', { headers: { 'content-type': 'application/octet-stream' } });
  });
}
const ask = (brand: string, id: string, secret = 'edit-secret'): Promise<Response> =>
  GET(new Request(`https://x/api/whatsapp-media?brand=${brand}&id=${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${secret}` } }));

test('the media of a message is read from the webhook and kept with it', async () => {
  const { file } = await loadWhatsApp();
  const by = new Map(file.messages.map((m) => [m.id, m]));
  assert.deepEqual(by.get('wamid.photo=')?.media, { id: '1001', mime: 'image/jpeg' });
  assert.equal(by.get('wamid.photo=')?.text, '[image] The broken part');
  assert.deepEqual(by.get('wamid.voice')?.media, { id: '1002', mime: 'audio/ogg' });
  assert.deepEqual(by.get('wamid.page')?.media, { id: '1003', mime: 'text/html', name: 'invoice "final".html' });
  assert.equal(by.get('wamid.words')?.media, undefined);
  assert.deepEqual(parseWhatsAppFile(JSON.parse(JSON.stringify(file))), file);
  assert.equal(read({ id: 'x', type: 'image', image: { id: '../secret', mime_type: 'image/png' } }).media, undefined, 'only a plain number is a media id');
});

test('a photo is fetched from Meta with the client\'s own token and handed on', async () => {
  const meta = fakeMeta();
  try {
    const answer = await ask('brandbasket', 'wamid.photo=');
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('content-type'), 'image/jpeg');
    assert.equal(answer.headers.get('content-disposition'), 'inline');
    assert.equal(answer.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await answer.text(), 'BYTES');
    assert.deepEqual(seen.map((s) => s.auth), ['Bearer BB-TOKEN', 'Bearer BB-TOKEN']);
    assert.match(seen[0]!.url, /\/1001$/);
  } finally {
    meta.mock.restore();
  }
});

test('a file a browser could run is only ever offered as a download', async () => {
  const meta = fakeMeta({ mime: 'text/html' });
  try {
    const answer = await ask('brandbasket', 'wamid.page');
    assert.equal(answer.headers.get('content-type'), 'application/octet-stream');
    assert.equal(answer.headers.get('content-disposition'), "attachment; filename*=UTF-8''invoice%20%22final%22.html");
    assert.match(answer.headers.get('content-security-policy') ?? '', /sandbox/);
  } finally {
    meta.mock.restore();
  }
});

test('one client cannot reach another\'s files, and words have none', async () => {
  const meta = fakeMeta();
  try {
    assert.equal((await ask('oyechats', 'wamid.photo=')).status, 404);
    assert.equal((await ask('brandbasket', 'wamid.words')).status, 404);
    assert.equal((await ask('brandbasket', 'wamid.nothing')).status, 404);
    assert.equal((await ask('brandbasket', 'wamid.photo=', 'wrong')).status, 401);
    assert.equal(seen.length, 0, 'Meta is not asked');
  } finally {
    meta.mock.restore();
  }
});

test('the token is never sent to an address that is not Meta\'s', async () => {
  for (const url of ['https://evil.example/x', 'http://lookaside.fbsbx.com/x', 'https://fbsbx.com.evil.example/x']) {
    const meta = fakeMeta({ url });
    try {
      assert.equal((await ask('brandbasket', 'wamid.photo=')).status, 502, url);
      assert.equal(seen.length, 1, url);
    } finally {
      meta.mock.restore();
    }
  }
});

test('a file that is too big, gone from Meta, or behind an expired token says so plainly', async () => {
  const cases = [
    { options: { size: 30 * 1024 * 1024 }, status: 413, words: /too big/ },
    { options: { status: 404 }, status: 410, words: /7 days/ },
    { options: { status: 401, code: 190 }, status: 409, words: /token/i },
  ];
  for (const wanted of cases) {
    const meta = fakeMeta(wanted.options);
    try {
      const answer = await ask('brandbasket', 'wamid.photo=');
      assert.equal(answer.status, wanted.status);
      assert.match(((await answer.json()) as { error: string }).error, wanted.words);
    } finally {
      meta.mock.restore();
    }
  }
});
