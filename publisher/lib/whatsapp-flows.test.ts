import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFlowGraph, parseFlowGraphs, portsOf, type FlowGraph } from './whatsapp-flow-model.ts';
import { advance, evaluateCondition, fillText, isExpired, matchGraph, MAX_STEPS, readAnswer, startRun, validateFlow, type FlowSession } from './whatsapp-flows.ts';

const NOW = Date.parse('2026-12-01T10:00:00Z');
const MIN = 60_000;
type N = [string, string, Record<string, unknown>?];
type E = [string, string, string];
const make = (nodes: N[], edges: E[], trigger: FlowGraph['trigger'] = { type: 'keywords', keywords: ['order'] }, status: FlowGraph['status'] = 'active', priority = 0): FlowGraph =>
  parseFlowGraph({
    id: 'f1',
    name: 'Test',
    status,
    priority,
    trigger,
    nodes: [{ id: 'start', type: 'start', x: 0, y: 0, config: {} }, ...nodes.map(([id, type, config], i) => ({ id, type, x: i * 10, y: 0, config: config ?? {} }))],
    edges: edges.map(([from, fromPort, to]) => ({ from, fromPort, to })),
  });
const ctx = (flow: FlowGraph, now = NOW, windowOpen = true) => ({ flow, now, windowOpen });
const person = { phone: '919800000001', name: 'Asha Rao' };
const ctxOf = { templates: [{ id: 't1', name: 'offer', status: 'approved' as const, body: 'Hi {{1}}' }, { id: 't2', name: 'draft_one', status: 'draft' as const, body: 'Hi' }], groups: ['vip'] };

test('text and templates are sent in order with {{variables}} filled, and an unknown variable is empty', () => {
  const flow = make([['a', 'sendText', { text: 'Hi {{name}} {{ghost}}!' }], ['b', 'sendTemplate', { templateId: 't1', params: ['{{name}}'] }]], [['start', 'next', 'a'], ['a', 'next', 'b']]);
  const run = startRun(flow, person, NOW);
  assert.deepEqual(run.actions, [{ kind: 'text', text: 'Hi Asha Rao !' }, { kind: 'template', templateId: 't1', params: ['Asha Rao'] }]);
  assert.equal(run.session, null);
  assert.equal(run.ended, 'completed');
});

test('a Send Buttons waits, and a tapped button (or its typed words) takes that button port', () => {
  const flow = make(
    [['q', 'sendButtons', { text: 'Which?', buttons: ['Pricing', 'Support'] }], ['p', 'sendText', { text: 'Plans' }], ['s', 'sendText', { text: 'Help' }]],
    [['start', 'next', 'q'], ['q', 'btn0', 'p'], ['q', 'btn1', 's']],
  );
  const first = startRun(flow, person, NOW);
  assert.deepEqual(first.actions, [{ kind: 'buttons', text: 'Which?', buttons: ['Pricing', 'Support'] }]);
  assert.equal(first.session?.nodeId, 'q');
  assert.equal(first.session?.waitingFor, 'reply');
  const tapped = advance(first.session as FlowSession, { kind: 'text', text: 'Support' }, ctx(flow));
  assert.deepEqual(tapped.actions, [{ kind: 'text', text: 'Help' }]);
  assert.equal(tapped.session, null);
  assert.deepEqual(advance(first.session as FlowSession, { kind: 'text', text: '  pricing ' }, ctx(flow)).actions, [{ kind: 'text', text: 'Plans' }]);
});

test('words that match no button repeat the buttons twice, then the run ends quietly', () => {
  const flow = make([['q', 'sendButtons', { text: 'Which?', buttons: ['A', 'B'] }], ['x', 'sendText', { text: 'x' }]], [['start', 'next', 'q'], ['q', 'btn0', 'x'], ['q', 'btn1', 'x']]);
  let session = startRun(flow, person, NOW).session as FlowSession;
  for (let i = 1; i <= 2; i++) {
    const r = advance(session, { kind: 'text', text: 'what?' }, ctx(flow));
    assert.deepEqual(r.actions, [{ kind: 'buttons', text: 'Which?', buttons: ['A', 'B'] }]);
    assert.equal(r.session?.retries, i);
    session = r.session as FlowSession;
  }
  const last = advance(session, { kind: 'text', text: 'what?' }, ctx(flow));
  assert.equal(last.session, null);
  assert.deepEqual(last.actions, []);
  assert.equal(last.ended, 'invalid');
});

test('Ask Text keeps the answer in its variable and uses it later', () => {
  const flow = make(
    [['n', 'askText', { question: 'Your name?', variable: 'name', retryText: '' }], ['h', 'sendText', { text: 'Thanks {{name}}' }]],
    [['start', 'next', 'n'], ['n', 'success', 'h']],
  );
  const asked = startRun(flow, person, NOW);
  assert.deepEqual(asked.actions, [{ kind: 'text', text: 'Your name?' }]);
  const done = advance(asked.session as FlowSession, { kind: 'text', text: 'Ravi' }, ctx(flow));
  assert.deepEqual(done.actions, [{ kind: 'text', text: 'Thanks Ravi' }]);
});

test('Ask Number: a wrong answer gets the retry text twice, then the invalid output; a right one goes on', () => {
  const flow = make(
    [['n', 'askNumber', { question: 'How many?', variable: 'qty', retryText: 'Digits only please' }], ['ok', 'sendText', { text: 'Got {{qty}}' }], ['bad', 'sendText', { text: 'Giving up' }]],
    [['start', 'next', 'n'], ['n', 'success', 'ok'], ['n', 'invalid', 'bad']],
  );
  let session = startRun(flow, person, NOW).session as FlowSession;
  const one = advance(session, { kind: 'text', text: 'many' }, ctx(flow));
  assert.deepEqual(one.actions, [{ kind: 'text', text: 'Digits only please' }]);
  const two = advance(one.session as FlowSession, { kind: 'text', text: 'lots' }, ctx(flow));
  assert.deepEqual(two.actions, [{ kind: 'text', text: 'Digits only please' }]);
  const three = advance(two.session as FlowSession, { kind: 'text', text: 'dozens' }, ctx(flow));
  assert.deepEqual(three.actions, [{ kind: 'text', text: 'Giving up' }]);
  assert.equal(three.session, null);
  session = two.session as FlowSession;
  assert.deepEqual(advance(session, { kind: 'text', text: '3,5' }, ctx(flow)).actions, [{ kind: 'text', text: 'Got 3.5' }]);
});

test('answers are read by kind: number, email, phone and text', () => {
  assert.equal(readAnswer('askNumber', ' 12 '), '12');
  assert.equal(readAnswer('askNumber', '12a'), null);
  assert.equal(readAnswer('askEmail', 'Asha@Example.com'), 'asha@example.com');
  assert.equal(readAnswer('askEmail', 'asha@'), null);
  assert.equal(readAnswer('askPhone', '+91 98000-00001'), '919800000001');
  assert.equal(readAnswer('askPhone', '12'), null);
  assert.equal(readAnswer('askPhone', 'call me'), null);
  assert.equal(readAnswer('askText', '   '), null);
});

test('Ask Button Option takes the chosen button, keeps it in its variable, and uses the invalid output after two wrong answers', () => {
  const flow = make(
    [['q', 'askButtonOption', { question: 'Size?', buttons: ['Small', 'Large'], variable: 'size' }], ['s', 'sendText', { text: 'S {{size}}' }], ['l', 'sendText', { text: 'L {{size}}' }], ['x', 'sendText', { text: 'No idea' }]],
    [['start', 'next', 'q'], ['q', 'btn0', 's'], ['q', 'btn1', 'l'], ['q', 'invalid', 'x']],
  );
  const asked = startRun(flow, person, NOW);
  assert.deepEqual(advance(asked.session as FlowSession, { kind: 'text', text: 'large' }, ctx(flow)).actions, [{ kind: 'text', text: 'L Large' }]);
  let r = advance(asked.session as FlowSession, { kind: 'text', text: 'hmm' }, ctx(flow));
  r = advance(r.session as FlowSession, { kind: 'text', text: 'hmm' }, ctx(flow));
  assert.equal(r.session?.retries, 2);
  r = advance(r.session as FlowSession, { kind: 'text', text: 'hmm' }, ctx(flow));
  assert.deepEqual(r.actions, [{ kind: 'text', text: 'No idea' }]);
});

test('conditions branch true or false, and compare numbers and text', () => {
  assert.equal(evaluateCondition('equals', ' Yes ', 'yes'), true);
  assert.equal(evaluateCondition('notEquals', 'a', 'b'), true);
  assert.equal(evaluateCondition('contains', 'big red', 'RED'), true);
  assert.equal(evaluateCondition('contains', 'abc', ''), false);
  assert.equal(evaluateCondition('isEmpty', '  ', ''), true);
  assert.equal(evaluateCondition('greaterThan', '10', '9'), true);
  assert.equal(evaluateCondition('lessThan', '10', '9'), false);
  assert.equal(evaluateCondition('greaterThan', 'ten', '9'), false);
  const flow = make(
    [['set', 'setVariable', { name: 'plan', value: 'pro' }], ['c', 'condition', { variable: 'plan', op: 'equals', value: 'pro' }], ['t', 'sendText', { text: 'yes' }], ['f', 'sendText', { text: 'no' }]],
    [['start', 'next', 'set'], ['set', 'next', 'c'], ['c', 'true', 't'], ['c', 'false', 'f']],
  );
  assert.deepEqual(startRun(flow, person, NOW).actions, [{ kind: 'text', text: 'yes' }]);
});

test('setVariable substitutes other variables', () => {
  const flow = make([['s', 'setVariable', { name: 'greeting', value: 'Hello {{name}}' }], ['t', 'sendText', { text: '{{greeting}}!' }]], [['start', 'next', 's'], ['s', 'next', 't']]);
  assert.deepEqual(startRun(flow, person, NOW).actions, [{ kind: 'text', text: 'Hello Asha Rao!' }]);
});

test('a Delay pauses the run until the time; a tick before it does nothing, and a tick after resumes', () => {
  const flow = make([['d', 'delay', { minutes: 30 }], ['t', 'sendText', { text: 'Still there?' }]], [['start', 'next', 'd'], ['d', 'next', 't']]);
  const paused = startRun(flow, person, NOW);
  assert.deepEqual(paused.actions, []);
  assert.equal(paused.session?.waitingFor, 'timer');
  assert.equal(paused.session?.resumeAt, new Date(NOW + 30 * MIN).toISOString());
  const early = advance(paused.session as FlowSession, { kind: 'timer' }, ctx(flow, NOW + 10 * MIN));
  assert.equal(early.session, paused.session);
  assert.deepEqual(advance(paused.session as FlowSession, { kind: 'text', text: 'hello?' }, ctx(flow, NOW + 10 * MIN)).session, paused.session, 'a message does not move a waiting timer');
  const resumed = advance(paused.session as FlowSession, { kind: 'timer' }, ctx(flow, NOW + 31 * MIN));
  assert.deepEqual(resumed.actions, [{ kind: 'text', text: 'Still there?' }]);
  assert.equal(resumed.session, null);
});

test('after a Delay with the 24 hours closed no free-form message goes, the run ends quietly, but a template still can', () => {
  const flow = make([['d', 'delay', { minutes: 60 }], ['t', 'sendText', { text: 'hi' }]], [['start', 'next', 'd'], ['d', 'next', 't']]);
  const paused = startRun(flow, person, NOW).session as FlowSession;
  const closed = advance(paused, { kind: 'timer' }, ctx(flow, NOW + 61 * MIN, false));
  assert.deepEqual(closed.actions, []);
  assert.equal(closed.session, null);
  assert.equal(closed.ended, 'window');
  const withTemplate = make([['d', 'delay', { minutes: 60 }], ['t', 'sendTemplate', { templateId: 't1', params: ['x'] }]], [['start', 'next', 'd'], ['d', 'next', 't']]);
  const again = advance(startRun(withTemplate, person, NOW).session as FlowSession, { kind: 'timer' }, ctx(withTemplate, NOW + 61 * MIN, false));
  assert.equal(again.actions[0]?.kind, 'template');
});

test('Update Contact asks for a group and a name (never opt-in), Assign to Agent asks for the person; the name is usable afterwards', () => {
  const flow = make(
    [['u', 'updateContact', { addToGroup: 'vip', name: 'Asha R.' }], ['a', 'assignToAgent', { assignee: 'Meera' }], ['t', 'sendText', { text: 'Hi {{name}}' }]],
    [['start', 'next', 'u'], ['u', 'next', 'a'], ['a', 'next', 't']],
  );
  const run = startRun(flow, person, NOW);
  assert.deepEqual(run.actions, [{ kind: 'group', group: 'vip' }, { kind: 'name', name: 'Asha R.' }, { kind: 'assign', assignee: 'Meera' }, { kind: 'text', text: 'Hi Asha R.' }]);
  assert.ok(!run.actions.some((a) => JSON.stringify(a).includes('optIn')));
});

test('Jump To goes to another step, End stops, and a port with no connection ends the run', () => {
  const flow = make([['j', 'jumpTo', { nodeId: 't' }], ['skipped', 'sendText', { text: 'no' }], ['t', 'sendText', { text: 'yes' }], ['e', 'end']], [['start', 'next', 'j'], ['t', 'next', 'e'], ['skipped', 'next', 'e']]);
  const run = startRun(flow, person, NOW);
  assert.deepEqual(run.actions, [{ kind: 'text', text: 'yes' }]);
  assert.equal(run.ended, 'completed');
});

test('a loop that never waits is stopped after the step limit, and nothing runs away', () => {
  const flow = make([['a', 'sendText', { text: 'again' }], ['j', 'jumpTo', { nodeId: 'a' }]], [['start', 'next', 'a'], ['a', 'next', 'j']]);
  const run = startRun(flow, person, NOW);
  assert.equal(run.ended, 'loop');
  assert.equal(run.session, null);
  assert.ok(run.actions.length <= MAX_STEPS);
});

test('a loop that asks a question each time is allowed to go round, and waits', () => {
  const flow = make([['q', 'askText', { question: 'More?', variable: 'x', retryText: '' }]], [['start', 'next', 'q'], ['q', 'success', 'q']]);
  const first = startRun(flow, person, NOW);
  const second = advance(first.session as FlowSession, { kind: 'text', text: 'one' }, ctx(flow));
  assert.deepEqual(second.actions, [{ kind: 'text', text: 'More?' }]);
  assert.equal(second.session?.vars['x'], 'one');
});

test('a step that is gone ends the run quietly', () => {
  const flow = make([['q', 'askText', { question: 'Q', variable: 'x', retryText: '' }]], [['start', 'next', 'q']]);
  const session = { ...(startRun(flow, person, NOW).session as FlowSession), nodeId: 'ghost' };
  assert.equal(advance(session, { kind: 'text', text: 'x' }, ctx(flow)).ended, 'missing');
});

test('triggers: whole-word keywords in the order of priority, new contacts only, and only active flows', () => {
  const kw = (id: string, words: string[], priority: number, status: FlowGraph['status'] = 'active'): FlowGraph => ({ ...make([['a', 'sendText', { text: id }]], [['start', 'next', 'a']], { type: 'keywords', keywords: words }, status, priority), id });
  const fresh: FlowGraph = { ...make([['a', 'sendText', { text: 'welcome' }]], [['start', 'next', 'a']], { type: 'newContact' }, 'active', 5), id: 'new' };
  const list = [kw('b', ['order'], 2), kw('a', ['order', 'buy'], 1), kw('off', ['pizza'], 0, 'draft'), fresh];
  const pick = (text: string, known: boolean, typed = true) => matchGraph(list, { text, known, typed })?.id;
  assert.equal(pick('I want to ORDER now', true), 'a');
  assert.equal(pick('reorder', true), undefined, 'whole words only');
  assert.equal(pick('pizza', true), undefined, 'drafts do not answer');
  assert.equal(pick('hello', false), 'new');
  assert.equal(pick('hello', true), undefined);
  assert.equal(pick('order', false), 'a', 'priority decides, not the kind of trigger');
  assert.equal(pick('', false, false), 'new', 'a picture from a new person starts the new-contact flow');
  assert.equal(pick('order', true, false), undefined, 'keywords need typed text');
});

test('sessions expire 24 hours after the last activity (a Delay 24 hours after it was due)', () => {
  const flow = make([['q', 'askText', { question: 'Q', variable: 'x', retryText: '' }]], [['start', 'next', 'q']]);
  const session = startRun(flow, person, NOW).session as FlowSession;
  assert.equal(isExpired(session, NOW + 23 * 60 * MIN), false);
  assert.equal(isExpired(session, NOW + 25 * 60 * MIN), true);
  const timer: FlowSession = { ...session, waitingFor: 'timer', resumeAt: new Date(NOW + 60 * MIN).toISOString() };
  assert.equal(isExpired(timer, NOW + 24 * 60 * MIN), false);
  assert.equal(isExpired(timer, NOW + 26 * 60 * MIN), true);
});

test('fillText', () => {
  assert.equal(fillText('{{a}} {{ b }} {{c}} {x}', { a: '1', b: '2' }), '1 2  {x}');
});

/* ───────────────────────── reading ───────────────────────── */

test('reading: unknown step types, dangling edges, bad ports, two edges from one port and oversize are errors for that flow only', () => {
  const base = { id: 'f', name: 'x', nodes: [{ id: 'start', type: 'start', x: 0, y: 0 }, { id: 'a', type: 'sendText', x: 1, y: 1, config: { text: 'hi' } }], edges: [{ from: 'start', fromPort: 'next', to: 'a' }] };
  assert.equal(parseFlowGraph(base).nodes.length, 2);
  assert.throws(() => parseFlowGraph({ ...base, nodes: [...base.nodes, { id: 'z', type: 'rocket', x: 0, y: 0 }] }), /not known/);
  assert.throws(() => parseFlowGraph({ ...base, edges: [{ from: 'start', fromPort: 'next', to: 'nope' }] }), /not there/);
  assert.throws(() => parseFlowGraph({ ...base, edges: [{ from: 'start', fromPort: 'other', to: 'a' }] }), /does not have/);
  assert.throws(() => parseFlowGraph({ ...base, edges: [{ from: 'start', fromPort: 'next', to: 'a' }, { from: 'start', fromPort: 'next', to: 'a' }] }), /only one connection/);
  assert.throws(() => parseFlowGraph({ ...base, edges: [{ from: 'a', fromPort: 'next', to: 'start' }] }), /into the Start/);
  assert.throws(() => parseFlowGraph({ ...base, nodes: Array.from({ length: 61 }, (_, i) => ({ id: `n${i}`, type: 'end', x: 0, y: 0 })) }), /at most 60/);
  assert.throws(() => parseFlowGraph({ ...base, nodes: [{ id: 'start', type: 'start', x: 0, y: 0 }, { id: 'a', type: 'sendText', x: 0, y: 0, config: { text: 'x'.repeat(1025) } }] }), /1024/);
  assert.throws(() => parseFlowGraph({ ...base, nodes: [{ id: 'start', type: 'start', x: 0, y: 0 }, { id: 'q', type: 'sendButtons', x: 0, y: 0, config: { text: 'q', buttons: ['a', 'b', 'c', 'd'] } }] }), /three buttons/);
  assert.throws(() => parseFlowGraph({ ...base, trigger: { type: 'keywords', keywords: Array.from({ length: 21 }, (_, i) => `k${i}`) } }), /at most 20/);
  const bad: string[] = [];
  const list = parseFlowGraphs([base, { ...base, id: 'g', edges: [{ from: 'x', fromPort: 'next', to: 'a' }] }], (m) => bad.push(m));
  assert.deepEqual(list.map((f) => f.id), ['f']);
  assert.equal(bad.length, 1);
  assert.deepEqual(parseFlowGraphs(undefined), []);
  assert.throws(() => parseFlowGraphs('no'), /array/);
});

test('ports: one per button, success and invalid for asks, true and false for conditions, none for end', () => {
  const ports = (type: string, config: Record<string, unknown> = {}) => portsOf({ type: type as never, config }).map((p) => p.id);
  assert.deepEqual(ports('sendButtons', { buttons: ['a', 'b'] }), ['btn0', 'btn1']);
  assert.deepEqual(ports('askButtonOption', { buttons: ['a'] }), ['btn0', 'other', 'invalid']);
  assert.deepEqual(ports('askEmail'), ['success', 'invalid']);
  assert.deepEqual(ports('condition'), ['true', 'false']);
  assert.deepEqual(ports('sendText'), ['next']);
  assert.deepEqual(ports('end'), []);
  assert.deepEqual(ports('jumpTo'), []);
});

/* ───────────────────────── validation ───────────────────────── */

const complete = () =>
  make(
    [['n', 'askText', { question: 'Name?', variable: 'name', retryText: '' }], ['b', 'sendButtons', { text: 'Hi {{name}}', buttons: ['Pricing', 'Support'] }], ['p', 'sendText', { text: 'Plans' }], ['s', 'assignToAgent', { assignee: 'Meera' }]],
    [['start', 'next', 'n'], ['n', 'success', 'b'], ['b', 'btn0', 'p'], ['b', 'btn1', 's']],
  );

test('a complete flow has no problems', () => {
  assert.deepEqual(validateFlow(complete(), ctxOf), []);
});

test('validation says in plain sentences what is wrong', () => {
  const empty: FlowGraph = { ...complete(), trigger: null, nodes: [{ id: 'start', type: 'start', x: 0, y: 0, config: {} }], edges: [] };
  const sayings = validateFlow(empty, ctxOf);
  assert.ok(sayings.some((s) => /no trigger/.test(s)));
  assert.ok(sayings.some((s) => /Start step is not connected/.test(s)));
  assert.ok(sayings.some((s) => /no steps yet/.test(s)));

  const noKeywords = { ...complete(), trigger: { type: 'keywords' as const, keywords: [] } };
  assert.ok(validateFlow(noKeywords, ctxOf).some((s) => /no keywords/.test(s)));

  const unreachable = make([['a', 'sendText', { text: 'x' }], ['lost', 'sendText', { text: 'lost one' }]], [['start', 'next', 'a']]);
  assert.ok(validateFlow(unreachable, ctxOf).some((s) => /"lost one".*cannot be reached/.test(s)));

  const missing = make([['a', 'sendText', { text: '' }], ['b', 'askEmail', { question: '', variable: '1bad', retryText: '' }]], [['start', 'next', 'a'], ['a', 'next', 'b']]);
  const m = validateFlow(missing, ctxOf);
  assert.ok(m.some((s) => /Send Text has no message/.test(s)));
  assert.ok(m.some((s) => /Ask Email has no question/.test(s)));
  assert.ok(m.some((s) => /not a valid variable name/.test(s)));

  const open = make([['b', 'sendButtons', { text: 'q', buttons: ['Yes', 'No'] }], ['y', 'end']], [['start', 'next', 'b'], ['b', 'btn0', 'y']]);
  assert.ok(validateFlow(open, ctxOf).some((s) => /"No" output.*not connected/.test(s)));

  const cond = make([['c', 'condition', { variable: 'x', op: 'equals', value: '1' }]], [['start', 'next', 'c']]);
  assert.equal(validateFlow(cond, ctxOf).filter((s) => /not connected/.test(s)).length, 2);
});

test('validation checks templates, groups, delay, jump targets and unsafe loops', () => {
  const t = (id: string, params: string[] = ['x']) => make([['t', 'sendTemplate', { templateId: id, params }]], [['start', 'next', 't']]);
  assert.deepEqual(validateFlow(t('t1'), ctxOf), []);
  assert.ok(validateFlow(t('t2'), ctxOf).some((s) => /not approved/.test(s)));
  assert.ok(validateFlow(t('nope'), ctxOf).some((s) => /does not exist/.test(s)));
  assert.ok(validateFlow(t('t1', ['']), ctxOf).some((s) => /needs a value/.test(s)));

  const group = make([['u', 'updateContact', { addToGroup: 'ghosts' }]], [['start', 'next', 'u']]);
  assert.ok(validateFlow(group, ctxOf).some((s) => /group "ghosts" does not exist/.test(s)));
  assert.ok(validateFlow(make([['u', 'updateContact', {}]], [['start', 'next', 'u']]), ctxOf).some((s) => /nothing to change/.test(s)));
  assert.ok(validateFlow(make([['d', 'delay', { minutes: 0 }]], [['start', 'next', 'd']]), ctxOf).some((s) => /1 to 1440/.test(s)));
  assert.ok(validateFlow(make([['j', 'jumpTo', { nodeId: 'gone' }]], [['start', 'next', 'j']]), ctxOf).some((s) => /not there any more/.test(s)));

  const loop = make([['a', 'sendText', { text: 'x' }], ['j', 'jumpTo', { nodeId: 'a' }]], [['start', 'next', 'a'], ['a', 'next', 'j']]);
  assert.ok(validateFlow(loop, ctxOf).some((s) => /would loop/.test(s)));
  const safe = make([['q', 'askText', { question: 'More?', variable: 'x', retryText: '' }], ['j', 'jumpTo', { nodeId: 'q' }]], [['start', 'next', 'q'], ['q', 'success', 'j']]);
  assert.deepEqual(validateFlow(safe, ctxOf), []);
});
