/** The web address, the contact trigger and the history, end to end against a fake Meta. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

process.env['CHANNEL_KEY'] = '07'.repeat(32);
process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
delete process.env['WHATSAPP_AUTOMATION'];
delete process.env['WHATSAPP_GRAPH_URL'];

const { saveWhatsAppNumbers, saveWhatsAppCrm, loadWhatsAppCrm, loadFlowSessions, loadWhatsAppTeam } = await import('./store.ts');
const { POST } = await import('../api/_public/whatsapp-flow-hook.ts');
const { runContactTriggers, runDueFlowTimers } = await import('./whatsapp-flows-run.ts');
const { createFlowWebhook, publishFlowGraph } = await import('./whatsapp-flow-edit.ts');
const { addContact, createTemplate, setTemplateStatus, EMPTY_CRM } = await import('./whatsapp-crm.ts');
const { parseFlowGraph } = await import('./whatsapp-flow-model.ts');
const { brandConfig } = await import('./whatsapp-numbers.ts');
const { loadWhatsAppNumbers } = await import('./store.ts');
const { encrypt } = await import('./crypto.ts');

const AGREED = '919800000001';
const UNKNOWN = '919800000002';
let dir = '';
let token = '';
const sent: string[] = [];

const flow = (id: string, trigger: unknown, templateId: string) =>
  parseFlowGraph({
    id,
    name: id,
    status: 'draft',
    trigger,
    nodes: [
      { id: 'start', type: 'start', x: 0, y: 0, config: {} },
      { id: 't', type: 'sendTemplate', x: 0, y: 0, config: { templateId, params: ['{{first_name}}'] } },
      { id: 'a', type: 'assignToAgent', x: 0, y: 0, config: { assignee: '', mode: 'roundRobin', pool: ['meera'] } },
      { id: 'w', type: 'waitForStatus', x: 0, y: 0, config: { status: 'delivered', minutes: 1 } },
    ],
    edges: [
      { from: 'start', fromPort: 'next', to: 't' },
      { from: 't', fromPort: 'next', to: 'w' },
      { from: 'w', fromPort: 'timeout', to: 'a' },
    ],
  });

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-hook-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  const key = Buffer.from('07'.repeat(32), 'hex');
  await saveWhatsAppNumbers({ numbers: [{ brand: 'brandbasket', phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('BB-TOKEN', key) }] }, null);
  let crm = addContact(EMPTY_CRM, { phone: AGREED, name: 'Asha Rao', optIn: 'yes' }, Date.now() - 60_000);
  crm = addContact(crm, { phone: UNKNOWN, name: 'Ravi', optIn: 'unknown' }, Date.now() - 60_000);
  const made = createTemplate(crm, { name: 'hello', body: 'Hi {{1}}, welcome.', examples: ['Asha'] }, Date.now());
  crm = setTemplateStatus(made.crm, made.template.id, 'approved');
  crm = { ...crm, flowGraphs: [flow('hooked', { type: 'webhook' }, made.template.id), flow('changed', { type: 'contact', on: 'update', conditions: [{ field: 'tags', op: 'contains', value: 'vip' }] }, made.template.id)] };
  const hook = createFlowWebhook(crm, 'hooked');
  token = hook.token;
  await saveWhatsAppCrm('brandbasket', publishFlowGraph(publishFlowGraph(hook.crm, 'hooked'), 'changed'), null);
  mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    sent.push(String(JSON.parse(String(init?.body)).to));
    return Response.json({ messages: [{ id: `wamid.hook-${sent.length}` }] });
  });
});
after(async () => {
  mock.restoreAll();
  await rm(dir, { recursive: true, force: true });
});

const call = (body: unknown, bearer = token, id = 'hooked') =>
  POST(new Request(`https://x/api/public/v1/flows/hook?brand=brandbasket&flow=${id}`, { method: 'POST', headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify(body) }));
const config = async () => brandConfig((await loadWhatsAppNumbers()).file, 'brandbasket')!;

test('the web address needs the token and only starts for someone who agreed', async () => {
  assert.equal((await call({ phone: AGREED }, 'x'.repeat(40))).status, 404);
  assert.equal((await call({ phone: AGREED }, token, 'nothing')).status, 404);
  assert.equal((await call({ phone: 'abc' })).status, 400);
  assert.equal((await call({ phone: UNKNOWN })).status, 409);
  assert.equal((await call({ phone: '919800000009' })).status, 409);
  assert.equal(sent.length, 0);
  assert.equal((await call({ phone: AGREED })).status, 200);
  assert.deepEqual(sent, [AGREED]);
  assert.equal((await call({ phone: AGREED })).status, 409, 'already in it');
});

test('a wait for status that times out goes on, shares the chat out and keeps the history', async () => {
  await runDueFlowTimers('brandbasket', await config(), Date.now() + 120_000);
  assert.equal((await loadWhatsAppTeam('brandbasket')).file.chats[AGREED]?.assignee, 'meera');
  const [run] = (await loadFlowSessions('brandbasket')).file.history ?? [];
  assert.equal(run?.status, 'completed');
  assert.ok(run?.entries.some((e) => e.kind === 'sent') && run.entries.some((e) => e.text === 'Given to meera'));
});

test('a contact change starts its flow once, only after the first look', async () => {
  const before = sent.length;
  await runContactTriggers('brandbasket', await config(), Date.now());
  assert.equal(sent.length, before);
  const { file, etag } = await loadWhatsAppCrm('brandbasket');
  const other = '919800000003';
  await saveWhatsAppCrm('brandbasket', addContact(file, { phone: other, name: 'Tara', optIn: 'yes' }, Date.now()), etag);
  await runContactTriggers('brandbasket', await config(), Date.now());
  const again = await loadWhatsAppCrm('brandbasket');
  await saveWhatsAppCrm('brandbasket', { ...again.file, contacts: again.file.contacts.map((c) => (c.phone === other ? { ...c, tags: ['vip'] } : c)) }, again.etag);
  assert.equal((await runContactTriggers('brandbasket', await config(), Date.now())).started, 1);
  assert.equal((await runContactTriggers('brandbasket', await config(), Date.now())).started, 0);
});
