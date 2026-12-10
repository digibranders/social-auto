import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { parseFlowGraph, portsOf, readTrigger, type FlowGraph } from './whatsapp-flow-model.ts';
import { advance, matchGraph, startRun, validateFlow, MAX_FLOW_HOPS, type FlowSession, type FlowInput } from './whatsapp-flows.ts';
import { dateTimeValue, isOpenAt, readDate } from './whatsapp-flow-blocks.ts';

const NOW = Date.parse('2026-12-10T06:30:00Z'); // Thursday 12:00 in Asia/Kolkata
type N = [string, string, Record<string, unknown>?];
type E = [string, string, string];
const make = (nodes: N[], edges: E[], more: Partial<Record<'id' | 'status', string>> & { trigger?: unknown } = {}): FlowGraph =>
  parseFlowGraph({
    id: more.id ?? 'f1',
    name: more.id ?? 'Test',
    status: more.status ?? 'active',
    priority: 0,
    trigger: more.trigger ?? { type: 'keywords', keywords: ['go'] },
    nodes: [{ id: 'start', type: 'start', x: 0, y: 0, config: {} }, ...nodes.map(([id, type, config], i) => ({ id, type, x: i * 10, y: 0, config: config ?? {} }))],
    edges: edges.map(([from, fromPort, to]) => ({ from, fromPort, to })),
  });
const person = { phone: '919800000001', name: 'Asha Rao' };
const ctx = (flow: FlowGraph, flows: FlowGraph[] = [flow], now = NOW) => ({ flow, flows, now, windowOpen: true });
const reply = (text: string, more: Partial<Extract<FlowInput, { kind: 'text' }>> = {}): FlowInput => ({ kind: 'text', text, ...more });
const context = { templates: [], groups: [] };
const problems = (flow: FlowGraph, flows: FlowGraph[] = [flow]): string[] => validateFlow(flow, { ...context, flows });
const first = (flow: FlowGraph): FlowSession => startRun(flow, person, NOW, true, [flow]).session as FlowSession;
const rows = [{ title: 'Pricing', description: 'Our plans' }, { title: 'Support' }];

test('a list is sent, waits, and the chosen row takes its own way out', () => {
  const flow = make(
    [['l', 'askListOption', { question: 'Pick one', button: 'Menu', rows, variable: 'topic' }], ['s', 'sendText', { text: 'You chose {{topic}}' }]],
    [['start', 'next', 'l'], ['l', 'row0', 's'], ['l', 'row1', 's']],
  );
  assert.deepEqual(portsOf(flow.nodes[1]!).map((p) => p.id), ['row0', 'row1', 'invalid']);
  const run = startRun(flow, person, NOW);
  assert.deepEqual(run.actions, [{ kind: 'list', text: 'Pick one', button: 'Menu', rows: [{ title: 'Pricing', description: 'Our plans' }, { title: 'Support', description: '' }] }]);
  assert.deepEqual(advance(run.session as FlowSession, reply('support'), ctx(flow)).actions, [{ kind: 'text', text: 'You chose Support' }]);
  const again = advance(run.session as FlowSession, reply('what'), ctx(flow));
  assert.equal(again.actions[0]?.kind, 'list');
  assert.equal(again.session?.retries, 1);
  assert.deepEqual(problems(flow), []);
});

test('Send List branches per row and needs a button label and rows', () => {
  const flow = make([['l', 'sendList', { text: '', button: '', rows: [] }]], [['start', 'next', 'l']]);
  const found = problems(flow).join(' | ');
  assert.match(found, /no message/);
  assert.match(found, /words on its button/);
  assert.match(found, /one to ten choices/);
  assert.throws(() => make([['l', 'sendList', { rows: Array.from({ length: 11 }, () => ({ title: 'a' })) }]], []), /at most 10/);
});

test('media and a location are sent as written, with variables only after the host of the file address', () => {
  const flow = make(
    [
      ['m', 'sendMedia', { mediaKind: 'document', url: 'https://cdn.example.com/menu.pdf?for={{first_name}}', caption: 'Hi {{name}}', filename: 'menu.pdf' }],
      ['p', 'sendLocation', { latitude: '19.0760', longitude: '72.8777', name: 'Shop', address: 'Mumbai' }],
    ],
    [['start', 'next', 'm'], ['m', 'next', 'p']],
  );
  const run = startRun(flow, { ...person, fields: { first_name: 'Asha' } }, NOW);
  assert.deepEqual(run.actions, [
    { kind: 'media', mediaKind: 'document', url: 'https://cdn.example.com/menu.pdf?for=Asha', caption: 'Hi Asha Rao', filename: 'menu.pdf' },
    { kind: 'location', latitude: 19.076, longitude: 72.8777, name: 'Shop', address: 'Mumbai' },
  ]);
  assert.deepEqual(problems(flow), []);
});

test('a file address that is not a public https one cannot go live', () => {
  for (const url of ['', 'http://example.com/a.jpg', 'https://127.0.0.1/a.jpg', 'https://{{name}}.example.com/a.jpg', 'https://user:pw@example.com/a']) {
    assert.ok(problems(make([['m', 'sendMedia', { mediaKind: 'image', url }]], [['start', 'next', 'm']])).length > 0, url);
  }
  const bad = problems(make([['p', 'sendLocation', { latitude: '91', longitude: 'x' }]], [['start', 'next', 'p']])).join(' ');
  assert.match(bad, /latitude/);
  assert.match(bad, /longitude/);
});

test('Ask Date reads day-first dates and refuses ones that do not exist', () => {
  assert.equal(readDate('12/01/2027'), '2027-01-12');
  assert.equal(readDate('2027-01-12'), '2027-01-12');
  assert.equal(readDate('1.2.2027'), '2027-02-01');
  assert.equal(readDate('31/02/2027'), null);
  assert.equal(readDate('tomorrow'), null);
});

test('Ask URL, Ask Keyword, Ask File and Ask Location accept only their kind of answer', () => {
  const asks = (type: string, extra: Record<string, unknown> = {}): FlowGraph =>
    make([['a', type, { question: 'Q', variable: 'v', retryText: 'again', ...extra }], ['s', 'sendText', { text: 'got {{v}}' }]], [['start', 'next', 'a'], ['a', 'success', 's']]);
  const said = (flow: FlowGraph, input: FlowInput): string[] => advance(first(flow), input, ctx(flow)).actions.map((a) => ('text' in a ? a.text : a.kind));

  const url = asks('askUrl');
  assert.deepEqual(said(url, reply('https://example.com/x')), ['got https://example.com/x']);
  assert.deepEqual(said(url, reply('example dot com')), ['again']);

  const word = asks('askKeyword', { keywords: ['Yes', 'No'] });
  assert.deepEqual(said(word, reply(' YES ')), ['got Yes']);
  assert.deepEqual(said(word, reply('maybe')), ['again']);

  const file = asks('askFile');
  assert.deepEqual(said(file, reply('[document]', { type: 'document', media: { id: '9001', mime: 'application/pdf', name: 'bill.pdf' } })), ['got bill.pdf']);
  assert.deepEqual(said(file, reply('here')), ['again']);

  const where = asks('askLocation');
  assert.equal(startRun(where, person, NOW).actions[0]?.kind, 'locationRequest');
  assert.deepEqual(said(where, reply('[location]', { type: 'location', location: { latitude: 19.5, longitude: 72.25 } })), ['got 19.5,72.25']);
  assert.deepEqual(said(where, reply('Mumbai')), ['again']);

  assert.match(problems(asks('askKeyword', { keywords: [] })).join(' '), /word to accept/);
});

test('Switch takes the matching case, else the default', () => {
  const flow = make(
    [['v', 'setVariable', { name: 'c', value: 'Pune' }], ['w', 'switch', { variable: 'c', cases: ['mumbai', 'pune'] }], ['p', 'sendText', { text: 'P' }], ['d', 'sendText', { text: 'D' }]],
    [['start', 'next', 'v'], ['v', 'next', 'w'], ['w', 'case1', 'p'], ['w', 'default', 'd']],
  );
  assert.deepEqual(portsOf(flow.nodes[2]!).map((p) => p.id), ['case0', 'case1', 'default']);
  assert.deepEqual(startRun(flow, person, NOW).actions, [{ kind: 'text', text: 'P' }]);
  const other = make([['w', 'switch', { variable: 'name', cases: ['x'] }], ['d', 'sendText', { text: 'D' }]], [['start', 'next', 'w'], ['w', 'default', 'd']]);
  assert.deepEqual(startRun(other, person, NOW).actions, [{ kind: 'text', text: 'D' }]);
  assert.match(problems(make([['w', 'switch', { variable: '', cases: [] }]], [['start', 'next', 'w']])).join(' '), /at least one case/);
});

test('Business Hours follows the zone, the days and a window that may pass midnight', () => {
  const hours = { timezone: 'Asia/Kolkata', days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' };
  assert.equal(isOpenAt(hours, NOW), true);
  assert.equal(isOpenAt(hours, Date.parse('2026-12-10T12:30:00Z')), false); // 18:00 exactly
  assert.equal(isOpenAt(hours, Date.parse('2026-12-12T06:30:00Z')), false); // Saturday
  const night = { timezone: 'Asia/Kolkata', days: [4], from: '22:00', to: '02:00' };
  assert.equal(isOpenAt(night, Date.parse('2026-12-10T19:30:00Z')), true); // Friday 01:00, from Thursday night
  assert.equal(isOpenAt(night, Date.parse('2026-12-09T19:30:00Z')), false); // Thursday 01:00
  const flow = make([['h', 'businessHours', hours], ['o', 'sendText', { text: 'open' }], ['c', 'sendText', { text: 'closed' }]], [['start', 'next', 'h'], ['h', 'open', 'o'], ['h', 'closed', 'c']]);
  assert.deepEqual(startRun(flow, person, NOW).actions, [{ kind: 'text', text: 'open' }]);
  assert.deepEqual(problems(flow), []);
  assert.match(problems(make([['h', 'businessHours', { timezone: 'Mars/Base', days: [], from: '9', to: '9' }]], [['start', 'next', 'h']])).join(' '), /time zone.*day.*time/s);
});

test('Date and Time keeps the moment in a variable', () => {
  assert.equal(dateTimeValue('date', 'Asia/Kolkata', NOW), '2026-12-10');
  assert.equal(dateTimeValue('time', 'Asia/Kolkata', NOW), '12:00');
  assert.equal(dateTimeValue('dateTime', 'Asia/Kolkata', NOW), '2026-12-10 12:00');
  assert.equal(dateTimeValue('weekday', 'Asia/Kolkata', NOW), 'Thursday');
  const flow = make([['d', 'dateTime', { variable: 'today', timezone: 'Asia/Kolkata', format: 'weekday' }], ['s', 'sendText', { text: '{{today}}' }]], [['start', 'next', 'd'], ['d', 'next', 's']]);
  assert.deepEqual(startRun(flow, person, NOW).actions, [{ kind: 'text', text: 'Thursday' }]);
});

test('Go to Flow carries on in the other flow with the same variables, and waits there', () => {
  const b = make([['q', 'askText', { question: 'Hi {{c}}?', variable: 'x' }]], [['start', 'next', 'q']], { id: 'b' });
  const a = make([['v', 'setVariable', { name: 'c', value: 'there' }], ['g', 'goToFlow', { flowId: 'b' }]], [['start', 'next', 'v'], ['v', 'next', 'g']], { id: 'a' });
  const run = startRun(a, person, NOW, true, [a, b]);
  assert.deepEqual(run.actions, [{ kind: 'text', text: 'Hi there?' }]);
  assert.equal(run.session?.flowId, 'b');
  assert.equal(run.session?.nodeId, 'q');
  assert.deepEqual(problems(a, [a, b]), []);
  assert.equal(startRun(a, person, NOW, true, [a, { ...b, status: 'draft' }]).ended, 'missing');
});

test('flows that send each other round never run away: refused at publish and stopped when running', () => {
  const a = make([['g', 'goToFlow', { flowId: 'b' }]], [['start', 'next', 'g']], { id: 'a' });
  const b = make([['g', 'goToFlow', { flowId: 'a' }]], [['start', 'next', 'g']], { id: 'b' });
  assert.match(problems(a, [a, b]).join(' '), /round in a circle/);
  assert.equal(startRun(a, person, NOW, true, [a, b]).ended, 'loop');
  assert.match(problems(make([['g', 'goToFlow', { flowId: 'a' }]], [['start', 'next', 'g']], { id: 'a' })).join(' '), /itself/);

  // Through a Delay each hop is counted in the person's session, until it is stopped.
  const x = make([['d', 'delay', { minutes: 1 }], ['g', 'goToFlow', { flowId: 'y' }]], [['start', 'next', 'd'], ['d', 'next', 'g']], { id: 'x' });
  const y = make([['d', 'delay', { minutes: 1 }], ['g', 'goToFlow', { flowId: 'x' }]], [['start', 'next', 'd'], ['d', 'next', 'g']], { id: 'y' });
  let run = startRun(x, person, NOW, true, [x, y]);
  let hops = 0;
  for (let now = NOW; run.session && hops < 50; hops++) {
    now += 120_000;
    const flow = run.session.flowId === 'x' ? x : y;
    run = advance(run.session, { kind: 'timer' }, ctx(flow, [x, y], now));
  }
  assert.equal(hops, MAX_FLOW_HOPS + 1);
  assert.equal(run.ended, 'loop');
});

test('keywords can match inside the message, as the whole message, or at its start', () => {
  const run = (match: string | undefined, text: string): boolean =>
    matchGraph([make([], [], { trigger: { type: 'keywords', keywords: ['price'], ...(match ? { match } : {}) } })], { text, known: true, typed: true }) !== null;
  assert.equal(run(undefined, 'the price please'), true);
  assert.equal(run('exact', ' PRICE '), true);
  assert.equal(run('exact', 'the price'), false);
  assert.equal(run('startsWith', 'price list'), true);
  assert.equal(run('startsWith', 'prices'), false);
  assert.equal(run('startsWith', 'the price'), false);
  assert.deepEqual(readTrigger({ type: 'keywords', keywords: ['a'], match: 'contains' }, 'x'), { type: 'keywords', keywords: ['a'] });
  assert.throws(() => readTrigger({ type: 'keywords', keywords: ['a'], match: 'regex' }, 'x'), /match/);
});

/* ───────────────────────── through the service ───────────────────────── */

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

const { POST } = await import('../api/whatsapp-crm.ts');
const { saveClients, saveWhatsAppNumbers, loadWhatsAppCrm, loadFlowSessions } = await import('./store.ts');
const { onIncoming } = await import('./whatsapp-automation.ts');
const { encrypt } = await import('./crypto.ts');
const { parseWhatsAppWebhook } = await import('./whatsapp.ts');

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-blocks-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  await saveClients({ clients: [{ brand: 'oyechats', createdAt: new Date().toISOString() }] }, null);
  const key = Buffer.from('07'.repeat(32), 'hex');
  await saveWhatsAppNumbers({ numbers: [{ brand: 'brandbasket', phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('BB-TOKEN', key) }] }, null);
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const post = async (body: Record<string, unknown>): Promise<{ status: number; body: Record<string, any> }> => {
  const answer = await POST(new Request('https://x/api/whatsapp-crm', { method: 'POST', headers: { authorization: 'Bearer edit-secret', 'content-type': 'application/json' }, body: JSON.stringify({ brand: 'brandbasket', ...body }) }));
  return { status: answer.status, body: (await answer.json()) as Record<string, any> };
};
const ok = async (body: Record<string, unknown>): Promise<Record<string, any>> => {
  const answer = await post(body);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body;
};
const n = (id: string, type: string, config: Record<string, unknown> = {}) => ({ id, type, x: 0, y: 0, config });
const publish = async (name: string, trigger: unknown, nodes: unknown[], edges: E[]): Promise<string> => {
  const { id } = await ok({ action: 'createFlowGraph', name });
  await ok({ action: 'saveFlowGraph', id, name, trigger, nodes: [n('start', 'start'), ...nodes], edges: edges.map(([from, fromPort, to]) => ({ from, fromPort, to })) });
  await ok({ action: 'publishFlowGraph', id });
  return id as string;
};

test('over the service: the new messages reach Meta, a list reply and a place are read, and the other flow takes over', async () => {
  const calls: any[] = [];
  let counter = 0;
  mock.method(globalThis, 'fetch', async (_input: unknown, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)));
    return Response.json({ messages: [{ id: `wamid.b-${++counter}` }] });
  });
  const askPlace = await publish('Place', { type: 'keywords', keywords: ['place'] }, [n('a', 'askLocation', { question: 'Where are you?', variable: 'where', retryText: 'Share it' }), n('s', 'sendText', { text: 'At {{where}}' })], [['start', 'next', 'a'], ['a', 'success', 's']]);
  await publish(
    'Menu',
    { type: 'keywords', keywords: ['menu'], match: 'exact' },
    [
      n('m', 'sendMedia', { mediaKind: 'image', url: 'https://cdn.example.com/a.jpg', caption: 'Look' }),
      n('p', 'sendLocation', { latitude: '1.5', longitude: '2.5', name: 'Shop', address: 'Road' }),
      n('l', 'sendList', { text: 'Pick', button: 'Open', rows }),
      n('g', 'goToFlow', { flowId: askPlace }),
    ],
    [['start', 'next', 'm'], ['m', 'next', 'p'], ['p', 'next', 'l'], ['l', 'row0', 'g'], ['l', 'row1', 'g']],
  );
  const from = '919800000077';
  const incoming = (message: Record<string, unknown>) => parseWhatsAppWebhook({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '111222333' }, messages: [{ id: `in-${++counter}`, from, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] } }] }] }, Date.now()).messages;

  await onIncoming(incoming({ type: 'text', text: { body: 'menu' } }), Date.now());
  assert.deepEqual(calls.map((c) => c.type), ['image', 'location', 'interactive']);
  assert.deepEqual(calls[0].image, { link: 'https://cdn.example.com/a.jpg', caption: 'Look' });
  assert.deepEqual(calls[1].location, { latitude: 1.5, longitude: 2.5, name: 'Shop', address: 'Road' });
  assert.deepEqual(calls[2].interactive, { type: 'list', body: { text: 'Pick' }, action: { button: 'Open', sections: [{ rows: [{ id: 'row_1', title: 'Pricing', description: 'Our plans' }, { id: 'row_2', title: 'Support' }] }] } });

  await onIncoming(incoming({ type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'row_2', title: 'Support' } } }), Date.now());
  assert.deepEqual(calls[3].interactive, { type: 'location_request_message', body: { text: 'Where are you?' }, action: { name: 'send_location' } });
  assert.equal((await loadFlowSessions('brandbasket')).file.sessions[0]?.flowId, askPlace);

  await onIncoming(incoming({ type: 'location', location: { latitude: 19.5, longitude: 72.25 } }), Date.now());
  assert.equal(calls[4].text.body, 'At 19.5,72.25');
  mock.restoreAll();
});

test('over the service: a flow is archived, stops answering, cannot be changed, and is restored as a draft', async () => {
  const id = await publish('Old', { type: 'keywords', keywords: ['old'] }, [n('s', 'sendText', { text: 'old' })], [['start', 'next', 's']]);
  const found = async () => (await loadWhatsAppCrm('brandbasket')).file.flowGraphs?.find((f) => f.id === id);
  assert.ok((await found())?.createdAt);
  await ok({ action: 'archiveFlowGraph', id });
  assert.equal((await found())?.status, 'archived');
  assert.equal((await post({ action: 'publishFlowGraph', id })).status, 409);
  assert.equal((await post({ action: 'saveFlowGraph', id, name: 'x', trigger: null, nodes: [n('start', 'start')], edges: [] })).status, 409);
  await ok({ action: 'restoreFlowGraph', id });
  assert.equal((await found())?.status, 'draft');
  assert.ok((await found())?.createdAt);
});
