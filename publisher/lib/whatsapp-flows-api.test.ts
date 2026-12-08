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
const { saveClients, saveWhatsAppNumbers, loadWhatsApp, saveWhatsApp, loadWhatsAppCrm, loadWhatsAppTeam, loadFlowSessions } = await import('./store.ts');
const { onIncoming, runAllSequences } = await import('./whatsapp-automation.ts');
const { encrypt } = await import('./crypto.ts');
const { addSent } = await import('./whatsapp.ts');

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-flows-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  await saveClients({ clients: [{ brand: 'oyechats', createdAt: new Date().toISOString() }] }, null);
  const key = Buffer.from('07'.repeat(32), 'hex');
  await saveWhatsAppNumbers({ numbers: [{ brand: 'brandbasket', phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('BB-TOKEN', key) }, { brand: 'oyechats', phoneNumberId: '444555666', wabaId: '999000222', token: encrypt('OC-TOKEN', key) }] }, null);
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const authed = { authorization: 'Bearer edit-secret' };
const post = (brand: string, body: Record<string, unknown>): Promise<Response> =>
  POST(new Request('https://x/api/whatsapp-crm', { method: 'POST', headers: { ...authed, 'content-type': 'application/json' }, body: JSON.stringify({ brand, ...body }) }));
const ok = async (brand: string, body: Record<string, unknown>): Promise<Record<string, any>> => {
  const answer = await post(brand, body);
  assert.equal(answer.status, 200, JSON.stringify(await answer.clone().json()));
  return (await answer.json()) as Record<string, any>;
};
const read = async (brand: string): Promise<Record<string, any>> => (await (await GET(new Request(`https://x/api/whatsapp-crm?brand=${brand}`, { headers: authed }))).json()) as never;

type Call = { url: string; auth: string | null; body: any };
let calls: Call[] = [];
let counter = 0;
let metaMode: 'ok' | 'token' = 'ok';
const fakeMeta = () =>
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), auth: new Headers(init?.headers).get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (metaMode === 'token') return Response.json({ error: { code: 190, message: 'expired' } }, { status: 401 });
    return Response.json({ messages: [{ id: `wamid.flow-${++counter}` }] });
  });
const sentTo = (to: string): string[] => calls.filter((c) => c.body?.to === to).map((c) => c.body.text?.body ?? c.body.interactive?.body?.text ?? `[template ${c.body.template?.name}]`);

const message = (from: string, text: string, phoneNumberId = '111222333', type = 'text') => ({ id: `in-${++counter}`, from, name: 'Asha Rao', type, text, at: new Date().toISOString(), phoneNumberId });

const node = (id: string, type: string, x: number, config: Record<string, unknown> = {}) => ({ id, type, x, y: 100, config });
const demoNodes = () => [
  node('start', 'start', 0),
  node('ask', 'askText', 200, { question: 'What is your name?', variable: 'name', retryText: '' }),
  node('menu', 'sendButtons', 400, { text: 'Hi {{name}}, what do you need?', buttons: ['Pricing', 'Support'] }),
  node('price', 'sendText', 600, { text: 'Plans start at 999.' }),
  node('help', 'assignToAgent', 600, { assignee: 'Meera' }),
];
const demoEdges = () => [
  { from: 'start', fromPort: 'next', to: 'ask' },
  { from: 'ask', fromPort: 'success', to: 'menu' },
  { from: 'menu', fromPort: 'btn0', to: 'price' },
  { from: 'menu', fromPort: 'btn1', to: 'help' },
];
const trigger = { type: 'keywords', keywords: ['order'] };

async function publishDemo(brand: string, name = 'Order'): Promise<string> {
  const id = (await ok(brand, { action: 'createFlowGraph', name }))['id'] as string;
  await ok(brand, { action: 'saveFlowGraph', id, name, trigger, nodes: demoNodes(), edges: demoEdges() });
  await ok(brand, { action: 'publishFlowGraph', id });
  return id;
}

/** The person's last message is kept, so the 24 hours are open for a timer. */
async function keepInbound(from: string, at: number): Promise<void> {
  const current = await loadWhatsApp();
  await saveWhatsApp(addSent(current.file, { id: `kept-${++counter}`, direction: 'in', contact: from, type: 'text', text: 'hi', at: new Date(at).toISOString(), phoneNumberId: '111222333' }), current.etag);
}

test('a new flow is a draft with a Start step; saving checks the shape but allows an incomplete draft', async () => {
  const id = (await ok('brandbasket', { action: 'createFlowGraph', name: 'Draft one' }))['id'] as string;
  const flow = (await read('brandbasket'))['crm'].flowGraphs[0];
  assert.deepEqual([flow.id, flow.status, flow.trigger, flow.nodes.length], [id, 'draft', null, 1]);
  await ok('brandbasket', { action: 'saveFlowGraph', id, name: 'Draft one', trigger: null, nodes: [node('start', 'start', 0), node('t', 'sendText', 10, { text: '' })], edges: [] });
  for (const bad of [
    { nodes: [node('start', 'start', 0), node('x', 'rocket', 10)], edges: [] },
    { nodes: [node('start', 'start', 0)], edges: [{ from: 'start', fromPort: 'next', to: 'ghost' }] },
    { nodes: [node('x', 'sendText', 0)], edges: [] },
  ]) {
    assert.equal((await post('brandbasket', { action: 'saveFlowGraph', id, name: 'x', trigger: null, ...bad })).status, 400);
  }
  assert.equal((await post('brandbasket', { action: 'saveFlowGraph', id: 'ghost', name: 'x', nodes: [], edges: [] })).status, 404);
  await ok('brandbasket', { action: 'deleteFlowGraph', id });
  assert.equal((await read('brandbasket'))['crm'].flowGraphs.length, 0);
});

test('publishing is refused with the problems while the flow is not valid, and works once it is', async () => {
  const id = (await ok('brandbasket', { action: 'createFlowGraph', name: 'Not ready' }))['id'] as string;
  const refused = await post('brandbasket', { action: 'publishFlowGraph', id });
  assert.equal(refused.status, 409);
  const body = (await refused.json()) as { problems: string[] };
  assert.ok(body.problems.some((p) => /no trigger/.test(p)));
  const checked = await ok('brandbasket', { action: 'validateFlowGraph', id });
  assert.deepEqual(checked['problems'], body.problems);
  assert.ok(Array.isArray(checked['nodes']));
  await ok('brandbasket', { action: 'saveFlowGraph', id, name: 'Not ready', trigger, nodes: demoNodes(), edges: demoEdges() });
  await ok('brandbasket', { action: 'publishFlowGraph', id });
  assert.equal((await read('brandbasket'))['crm'].flowGraphs.find((f: any) => f.id === id).status, 'active');
  assert.equal((await post('brandbasket', { action: 'saveFlowGraph', id, name: 'x', trigger, nodes: demoNodes(), edges: demoEdges() })).status, 409, 'a live flow is not edited');
  await ok('brandbasket', { action: 'unpublishFlowGraph', id });
  assert.equal((await read('brandbasket'))['crm'].flowGraphs.find((f: any) => f.id === id).status, 'draft');
  await ok('brandbasket', { action: 'deleteFlowGraph', id });
});

test('flows are put in order, and the order must name every flow once', async () => {
  const a = (await ok('brandbasket', { action: 'createFlowGraph', name: 'A' }))['id'];
  const b = (await ok('brandbasket', { action: 'createFlowGraph', name: 'B' }))['id'];
  assert.equal((await post('brandbasket', { action: 'reorderFlowGraphs', ids: [a] })).status, 400);
  await ok('brandbasket', { action: 'reorderFlowGraphs', ids: [b, a] });
  const list = (await read('brandbasket'))['crm'].flowGraphs as { id: string; priority: number }[];
  assert.deepEqual(list.sort((x, y) => x.priority - y.priority).map((f) => f.id), [b, a]);
  await ok('brandbasket', { action: 'deleteFlowGraph', id: a });
  await ok('brandbasket', { action: 'deleteFlowGraph', id: b });
});

test('an active flow answers a keyword, takes the answers, and the buttons route the person; the old keyword flows do not also answer', async () => {
  const id = await publishDemo('brandbasket');
  await ok('brandbasket', { action: 'createFlow', name: 'Old order', keywords: ['order'], reply: 'OLD REPLY' });
  await ok('brandbasket', { action: 'setFlowEnabled', id: (await read('brandbasket'))['crm'].flows[0].id, enabled: true });
  calls = [];
  const meta = fakeMeta();
  try {
    await onIncoming([message('919800000001', 'I want to ORDER')], Date.now());
    assert.deepEqual(sentTo('919800000001'), ['What is your name?']);
    assert.equal((await read('brandbasket'))['flowSessions'][id], 1);
    await onIncoming([message('919800000001', 'Ravi')], Date.now());
    assert.deepEqual(sentTo('919800000001').slice(1), ['Hi Ravi, what do you need?']);
    assert.equal(calls.at(-1)?.body.interactive.action.buttons[1].reply.title, 'Support');
    await onIncoming([message('919800000001', 'Support', '111222333', 'interactive')], Date.now());
    assert.equal(sentTo('919800000001').length, 2, 'assigning sends nothing');
    assert.equal((await loadWhatsAppTeam('brandbasket')).file.chats['919800000001']?.assignee, 'Meera');
    assert.equal((await read('brandbasket'))['flowSessions'][id], undefined, 'finished');
    assert.ok(!calls.some((c) => c.body?.text?.body === 'OLD REPLY'));
    assert.ok(calls.every((c) => c.auth === 'Bearer BB-TOKEN'));
    const kept = (await loadWhatsApp()).file.messages.filter((m) => m.direction === 'out');
    assert.equal(kept.length, 2);
  } finally {
    meta.mock.restore();
  }
  // With the flow's keyword answered, a reply "Pricing" outside a run is not a flow answer: the old rules apply again.
  await ok('brandbasket', { action: 'unpublishFlowGraph', id });
  await ok('brandbasket', { action: 'deleteFlowGraph', id });
  await ok('brandbasket', { action: 'deleteFlow', id: (await read('brandbasket'))['crm'].flows[0].id });
});

test('while a person answers a question the keyword does not start another flow, and two people do not interfere', async () => {
  const id = await publishDemo('brandbasket');
  calls = [];
  const meta = fakeMeta();
  try {
    await onIncoming([message('919800000011', 'order'), message('919800000012', 'order')], Date.now());
    await onIncoming([message('919800000011', 'order')], Date.now()); // the answer to "What is your name?"
    assert.deepEqual(sentTo('919800000011'), ['What is your name?', 'Hi order, what do you need?']);
    assert.deepEqual(sentTo('919800000012'), ['What is your name?']);
    await onIncoming([message('919800000012', 'Meera')], Date.now());
    assert.deepEqual(sentTo('919800000012')[1], 'Hi Meera, what do you need?');
    assert.equal((await read('brandbasket'))['flowSessions'][id], 2);
  } finally {
    meta.mock.restore();
  }
  await ok('brandbasket', { action: 'unpublishFlowGraph', id });
  await ok('brandbasket', { action: 'deleteFlowGraph', id });
});

test("another client's flows are never touched and never answer", async () => {
  const mine = await publishDemo('oyechats', 'Other client order');
  calls = [];
  const meta = fakeMeta();
  try {
    await onIncoming([message('919800000021', 'order', '111222333')], Date.now());
    assert.deepEqual(calls, [], "the other client's flow does not answer on this number");
    await onIncoming([message('919800000021', 'order', '444555666')], Date.now());
    assert.deepEqual(sentTo('919800000021'), ['What is your name?']);
    assert.equal((calls as Call[])[0]?.auth, 'Bearer OC-TOKEN');
    assert.equal((await loadFlowSessions('brandbasket')).file.sessions.some((s) => s.contact === '919800000021'), false);
  } finally {
    meta.mock.restore();
  }
  assert.equal((await read('brandbasket'))['crm'].flowGraphs.length, 0);
  await ok('oyechats', { action: 'unpublishFlowGraph', id: mine });
  await ok('oyechats', { action: 'deleteFlowGraph', id: mine });
});

test('a new-contact flow answers only the first message of someone who is not a contact yet', async () => {
  const id = (await ok('brandbasket', { action: 'createFlowGraph', name: 'Welcome' }))['id'] as string;
  await ok('brandbasket', { action: 'saveFlowGraph', id, name: 'Welcome', trigger: { type: 'newContact' }, nodes: [node('start', 'start', 0), node('t', 'sendText', 100, { text: 'Welcome {{name}}!' })], edges: [{ from: 'start', fromPort: 'next', to: 't' }] });
  await ok('brandbasket', { action: 'publishFlowGraph', id });
  calls = [];
  const meta = fakeMeta();
  try {
    await onIncoming([message('919800000031', 'hello')], Date.now());
    await onIncoming([message('919800000031', 'hello again')], Date.now());
    assert.deepEqual(sentTo('919800000031'), ['Welcome Asha Rao!']);
    assert.equal((await loadWhatsAppCrm('brandbasket')).file.contacts.find((c) => c.phone === '919800000031')?.optIn, 'unknown', 'a flow never sets opt-in');
  } finally {
    meta.mock.restore();
  }
  await ok('brandbasket', { action: 'unpublishFlowGraph', id });
  await ok('brandbasket', { action: 'deleteFlowGraph', id });
});

test('nothing is sent and no run is started while publishing is off', async () => {
  const id = await publishDemo('brandbasket');
  process.env['SOCIAL_PUBLISHING_ENABLED'] = 'false';
  calls = [];
  const meta = fakeMeta();
  try {
    await onIncoming([message('919800000041', 'order')], Date.now());
    assert.deepEqual(calls, []);
    assert.equal((await loadFlowSessions('brandbasket')).file.sessions.some((s) => s.contact === '919800000041'), false);
  } finally {
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
    meta.mock.restore();
  }
  await ok('brandbasket', { action: 'unpublishFlowGraph', id });
  await ok('brandbasket', { action: 'deleteFlowGraph', id });
});

test('an expired access token pauses the run where it was and shows the reply as not delivered', async () => {
  const id = await publishDemo('brandbasket');
  calls = [];
  const meta = fakeMeta();
  try {
    await onIncoming([message('919800000051', 'order')], Date.now());
    assert.equal((await loadFlowSessions('brandbasket')).file.sessions.find((s) => s.contact === '919800000051')?.nodeId, 'ask');
    metaMode = 'token';
    await onIncoming([message('919800000051', 'Ravi')], Date.now());
    const session = (await loadFlowSessions('brandbasket')).file.sessions.find((s) => s.contact === '919800000051');
    assert.equal(session?.nodeId, 'ask', 'still waiting for the answer');
    assert.equal(session?.vars['name'] ?? '', 'Asha Rao', 'nothing of the failed run was kept');
    assert.deepEqual((await loadWhatsApp()).file.messages.filter((m) => m.direction === 'out' && m.contact === '919800000051').map((m) => m.status), ['sent', 'failed']);
    metaMode = 'ok';
    await onIncoming([message('919800000051', 'Ravi')], Date.now());
    assert.deepEqual(sentTo('919800000051').at(-1), 'Hi Ravi, what do you need?');
  } finally {
    metaMode = 'ok';
    meta.mock.restore();
  }
  await ok('brandbasket', { action: 'unpublishFlowGraph', id });
  await ok('brandbasket', { action: 'deleteFlowGraph', id });
});

test('a Delay is resumed by the timer when due, and ends quietly when the 24 hours closed meanwhile', async () => {
  const id = (await ok('brandbasket', { action: 'createFlowGraph', name: 'Nudge' }))['id'] as string;
  await ok('brandbasket', { action: 'saveFlowGraph', id, name: 'Nudge', trigger: { type: 'keywords', keywords: ['nudge'] }, nodes: [node('start', 'start', 0), node('d', 'delay', 100, { minutes: 30 }), node('t', 'sendText', 200, { text: 'Still interested?' })], edges: [{ from: 'start', fromPort: 'next', to: 'd' }, { from: 'd', fromPort: 'next', to: 't' }] });
  await ok('brandbasket', { action: 'publishFlowGraph', id });
  calls = [];
  const meta = fakeMeta();
  const now = Date.now();
  try {
    await keepInbound('919800000061', now);
    await keepInbound('919800000062', now);
    await onIncoming([message('919800000061', 'nudge'), message('919800000062', 'nudge')], now);
    assert.deepEqual(calls, [], 'the Delay sends nothing yet');
    await runAllSequences(now + 10 * 60_000);
    assert.deepEqual(calls, [], 'not due');
    // 919800000062 wrote 25 hours ago: its window is closed at resume time.
    const current = await loadWhatsApp();
    await saveWhatsApp({ messages: current.file.messages.map((m) => (m.contact === '919800000062' ? { ...m, at: new Date(now - 25 * 3_600_000).toISOString() } : m)) }, current.etag);
    await runAllSequences(now + 31 * 60_000);
    assert.deepEqual(sentTo('919800000061'), ['Still interested?']);
    assert.deepEqual(sentTo('919800000062'), []);
    assert.equal((await loadFlowSessions('brandbasket')).file.sessions.filter((s) => s.contact.startsWith('9198000006')).length, 0);
  } finally {
    meta.mock.restore();
  }
  await ok('brandbasket', { action: 'unpublishFlowGraph', id });
  await ok('brandbasket', { action: 'deleteFlowGraph', id });
});

test('a template step is sent when approved, counts against the daily limit, and stops the run when the limit is reached', async () => {
  const made = await ok('brandbasket', { action: 'createTemplate', name: 'flow_offer', body: 'Hi {{1}}, offer', examples: ['Asha'], category: 'UTILITY' });
  const crmFile = (await loadWhatsAppCrm('brandbasket')).file;
  const { saveWhatsAppCrm } = await import('./store.ts');
  const loaded = await loadWhatsAppCrm('brandbasket');
  await saveWhatsAppCrm('brandbasket', { ...crmFile, templates: crmFile.templates.map((t) => (t.id === made['id'] ? { ...t, status: 'approved' as const } : t)) }, loaded.etag);
  const id = (await ok('brandbasket', { action: 'createFlowGraph', name: 'Tpl' }))['id'] as string;
  await ok('brandbasket', { action: 'saveFlowGraph', id, name: 'Tpl', trigger: { type: 'keywords', keywords: ['offer'] }, nodes: [node('start', 'start', 0), node('t', 'sendTemplate', 100, { templateId: made['id'], params: ['{{name}}'] })], edges: [{ from: 'start', fromPort: 'next', to: 't' }] });
  await ok('brandbasket', { action: 'publishFlowGraph', id });
  calls = [];
  const meta = fakeMeta();
  process.env['WHATSAPP_DAILY_CAP'] = '1';
  try {
    await onIncoming([message('919800000071', 'offer')], Date.now());
    assert.deepEqual(sentTo('919800000071'), ['[template flow_offer]']);
    assert.deepEqual(calls[0]?.body.template.components[0].parameters, [{ type: 'text', text: 'Asha Rao' }]);
    await onIncoming([message('919800000072', 'offer')], Date.now());
    assert.deepEqual(sentTo('919800000072'), [], 'the limit of 1 is reached');
    assert.equal((await read('brandbasket'))['usage'].sentToday, 1);
  } finally {
    delete process.env['WHATSAPP_DAILY_CAP'];
    meta.mock.restore();
  }
  await ok('brandbasket', { action: 'unpublishFlowGraph', id });
  await ok('brandbasket', { action: 'deleteFlowGraph', id });
});
