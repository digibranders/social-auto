import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, mock, test } from 'node:test';

let dir = '';
process.env['EDIT_SECRET'] = 'edit-secret';
process.env['CHANNEL_KEY'] = '07'.repeat(32);
delete process.env['WHATSAPP_PHONE_NUMBER_ID'];
delete process.env['WHATSAPP_ACCESS_TOKEN'];
delete process.env['WHATSAPP_WABA_ID'];
delete process.env['WHATSAPP_GRAPH_URL'];

const { GET, POST } = await import('../api/whatsapp-crm.ts');
const { saveWhatsAppNumbers, loadWhatsAppNumbers } = await import('./store.ts');
const { encrypt } = await import('./crypto.ts');

const NUMBERS = { numbers: [{ brand: 'brandbasket', phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('BB-TOKEN', Buffer.from('07'.repeat(32), 'hex')) }] };

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-templates-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  await saveWhatsAppNumbers(NUMBERS, null);
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const authed = { authorization: 'Bearer edit-secret' };
const post = (body: Record<string, unknown>): Promise<Response> =>
  POST(new Request('https://x/api/whatsapp-crm', { method: 'POST', headers: { ...authed, 'content-type': 'application/json' }, body: JSON.stringify({ brand: 'brandbasket', ...body }) }));
const templates = async (): Promise<any[]> => ((await (await GET(new Request('https://x/api/whatsapp-crm?brand=brandbasket', { headers: authed }))).json()) as { crm: { templates: any[] } }).crm.templates;
const ok = async (body: Record<string, unknown>): Promise<Record<string, any>> => {
  const answer = await post(body);
  assert.equal(answer.status, 200, JSON.stringify(await answer.clone().json()));
  return (await answer.json()) as Record<string, any>;
};

/** A stand-in for Meta that keeps what it was given, so a delete can be seen to hold. */
let held: Array<Record<string, any>> = [];
let calls: Array<{ method: string; url: URL; body: any }> = [];
beforeEach(() => {
  calls = [];
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ method, url, body });
    if (url.pathname.endsWith('/message_templates')) {
      if (method === 'POST') {
        if (held.some((t) => t['name'] === body.name && t['language'] === body.language)) return Response.json({ error: { message: 'already exists' } }, { status: 400 });
        const entry = { ...body, id: `${held.length + 5001}`, status: 'PENDING' };
        held.push(entry);
        return Response.json({ id: entry.id, status: 'PENDING' });
      }
      if (method === 'DELETE') {
        held = held.filter((t) => !(t['name'] === url.searchParams.get('name') && t['id'] === url.searchParams.get('hsm_id')));
        return Response.json({ success: true });
      }
      return Response.json({ data: held });
    }
    const one = held.find((t) => url.pathname.endsWith(`/${t['id']}`));
    if (one && method === 'POST') {
      Object.assign(one, body, { status: 'PENDING' });
      return Response.json({ success: true });
    }
    return Response.json({});
  });
});

const make = async (name: string): Promise<string> => (await ok({ action: 'createTemplate', name, body: 'Hello there.', examples: [], language: 'en' }))['id'] as string;

test('a submitted template is deleted at Meta too, and a sync does not bring it back', async () => {
  held = [];
  const id = await make('gone_soon');
  await ok({ action: 'submitTemplate', id });
  assert.equal((await templates()).find((t) => t.id === id)?.metaId, '5001');
  await ok({ action: 'deleteTemplate', id });
  const removed = calls.find((c) => c.method === 'DELETE');
  assert.deepEqual([removed?.url.searchParams.get('name'), removed?.url.searchParams.get('hsm_id')], ['gone_soon', '5001']);
  await ok({ action: 'syncTemplates' });
  assert.equal((await templates()).some((t) => t.name === 'gone_soon'), false);
});

test('when Meta refuses the delete the template is kept', async () => {
  held = [];
  const id = await make('stays');
  await ok({ action: 'submitTemplate', id });
  mock.restoreAll();
  mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => (init?.method === 'DELETE' ? Response.json({ error: { message: 'no' } }, { status: 400 }) : Response.json({ data: held })));
  assert.equal((await post({ action: 'deleteTemplate', id })).status, 502);
  assert.equal((await templates()).some((t) => t.id === id), true);
});

test('a draft is deleted without asking Meta, even with no number connected', async () => {
  const id = await make('never_sent');
  const { etag } = await loadWhatsAppNumbers();
  await saveWhatsAppNumbers({ numbers: [] }, etag);
  try {
    await ok({ action: 'deleteTemplate', id });
    assert.equal(calls.length, 0);
    assert.equal((await templates()).some((t) => t.id === id), false);
  } finally {
    await saveWhatsAppNumbers(NUMBERS, (await loadWhatsAppNumbers()).etag);
  }
});

test('a refused template is changed in place at Meta and goes back to review', async () => {
  held = [];
  const id = await make('try_again');
  await ok({ action: 'submitTemplate', id });
  held[0] = { ...held[0], status: 'REJECTED', rejected_reason: 'INVALID_FORMAT' };
  await ok({ action: 'syncTemplates' });
  assert.equal((await templates()).find((t) => t.id === id)?.status, 'rejected');
  assert.equal((await post({ action: 'submitTemplate', id })).status, 409, 'the same name cannot be sent as new');
  calls = [];
  await ok({ action: 'editTemplate', id, name: 'ignored', body: 'Hello again.', examples: [], category: 'MARKETING' });
  const edit = calls.find((c) => c.method === 'POST');
  assert.equal(edit?.url.pathname.endsWith('/5001'), true);
  assert.deepEqual(edit?.body, { category: 'MARKETING', components: [{ type: 'BODY', text: 'Hello again.' }] });
  const kept = (await templates()).find((t) => t.id === id);
  assert.deepEqual([kept.name, kept.body, kept.status, kept.rejectedReason], ['try_again', 'Hello again.', 'pending', undefined]);
});

test('a draft is changed here only, and a template under review cannot be changed', async () => {
  held = [];
  const id = await make('rough');
  await ok({ action: 'updateTemplate', id, body: 'Better words.', examples: [] });
  assert.equal(calls.length, 0);
  assert.equal((await templates()).find((t) => t.id === id)?.body, 'Better words.');
  await ok({ action: 'submitTemplate', id });
  assert.equal((await post({ action: 'updateTemplate', id, body: 'No.', examples: [] })).status, 409);
  assert.equal((await post({ action: 'editTemplate', id, body: 'No.', examples: [] })).status, 409);
});

test('after another number is connected, a sync turns its missing template into a draft that can be sent for approval again', async () => {
  held = [];
  const id = await make('moved_number');
  await ok({ action: 'submitTemplate', id });
  held[0] = { ...held[0], status: 'APPROVED' };
  await ok({ action: 'syncTemplates' });
  assert.equal((await templates()).find((t) => t.id === id)?.status, 'approved');
  held = [];
  assert.equal((await ok({ action: 'syncTemplates' }))['missing'] >= 1, true);
  const gone = (await templates()).find((t) => t.id === id);
  assert.deepEqual([gone?.status, gone?.notOnNumber, gone?.metaId], ['draft', true, undefined]);
  assert.equal((await ok({ action: 'submitTemplate', id }))['status'], 'PENDING');
  const again = (await templates()).find((t) => t.id === id);
  assert.deepEqual([again?.status, again?.notOnNumber], ['pending', undefined]);
});
