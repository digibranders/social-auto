/** The newer flow steps and triggers: failure branches, Wait for Status, template buttons, other answers, patterns and assigning. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFlowGraph, portsOf, type FlowGraph } from './whatsapp-flow-model.ts';
import { safePattern } from './whatsapp-flow-match.ts';
import { advance, branchPort, matchGraph, resumeAfterIo, startRun, validateFlow, type FlowSession } from './whatsapp-flows.ts';
import { readHookBody, takeHookCall, tokenMatches, HOOK_PER_MINUTE } from './whatsapp-flow-hook.ts';
import { hashHookToken } from './whatsapp-flow-edit.ts';

const NOW = Date.parse('2026-12-10T10:00:00Z');
type N = [string, string, Record<string, unknown>?];
type E = [string, string, string];
const make = (nodes: N[], edges: E[], trigger: unknown = { type: 'keywords', keywords: ['go'] }, start: Record<string, unknown> = {}, id = 'f1'): FlowGraph =>
  parseFlowGraph({ id, name: id, status: 'active', trigger, nodes: [{ id: 'start', type: 'start', x: 0, y: 0, config: start }, ...nodes.map(([nid, type, config]) => ({ id: nid, type, x: 0, y: 0, config: config ?? {} }))], edges: edges.map(([from, fromPort, to]) => ({ from, fromPort, to })) });
const person = { phone: '919800000001', name: 'Asha Rao' };
const text = (value: string) => ({ kind: 'text' as const, text: value });

test('a step told to carry on takes its failed exit when the send fails, and its normal one when it works', () => {
  const flow = make([['a', 'sendText', { text: 'a', continueOnFail: true }], ['ok', 'sendText', { text: 'ok' }], ['bad', 'sendText', { text: 'bad' }]], [['start', 'next', 'a'], ['a', 'next', 'ok'], ['a', 'failed', 'bad']]);
  const first = startRun(flow, person, NOW);
  assert.equal(first.io?.kind, 'send');
  const ctx = { flow, now: NOW, windowOpen: true };
  assert.deepEqual(resumeAfterIo(first.session as FlowSession, first.io!, { port: 'sent', vars: {} }, ctx).actions, [{ kind: 'text', text: 'ok' }]);
  assert.deepEqual(resumeAfterIo(first.session as FlowSession, first.io!, { port: 'failed', vars: {} }, ctx).actions, [{ kind: 'text', text: 'bad' }]);
});

test('Wait for Status goes on when the message is read, and by timeout when it is not in time', () => {
  const flow = make([['a', 'sendText', { text: 'a' }], ['w', 'waitForStatus', { status: 'read', minutes: 60 }], ['r', 'sendText', { text: 'read' }], ['t', 'sendText', { text: 'late' }]], [['start', 'next', 'a'], ['a', 'next', 'w'], ['w', 'reached', 'r'], ['w', 'timeout', 't']]);
  const session = startRun(flow, person, NOW).session as FlowSession;
  assert.equal(session.waitingFor, 'status');
  const at = (now: number, status?: string) => advance(session, { kind: 'timer', status }, { flow, now, windowOpen: true });
  assert.equal(at(NOW + 1000, 'delivered').session, session);
  assert.deepEqual(at(NOW + 1000, 'read').actions, [{ kind: 'text', text: 'read' }]);
  assert.deepEqual(at(NOW + 3_600_000).actions, [{ kind: 'text', text: 'late' }]);
});

test('a tapped button of a chosen template takes its own branch and wins over keywords', () => {
  const branches = { branches: [{ templateId: 't1', button: 'Yes' }, { templateId: 't1', button: 'No' }] };
  const buttons = make([['y', 'sendText', { text: 'yes' }], ['n', 'sendText', { text: 'no' }]], [['start', 'btn0', 'y'], ['start', 'btn1', 'n']], { type: 'templateButton' }, branches, 'tap');
  const words = make([['y', 'sendText', { text: 'kw' }]], [['start', 'next', 'y']], { type: 'keywords', keywords: ['no'] }, {}, 'kw');
  const opening = { text: 'No', known: true, typed: true, repliedTemplateId: 't1' };
  assert.equal(matchGraph([words, buttons], opening)?.id, 'tap');
  assert.equal(branchPort(buttons, opening), 'btn1');
  assert.deepEqual(startRun(buttons, person, NOW, true, [buttons], 'btn1').actions, [{ kind: 'text', text: 'no' }]);
  assert.equal(matchGraph([words, buttons], { ...opening, repliedTemplateId: undefined })?.id, 'kw');
});

test('an answer that is not a button goes to "any other answer" when it is connected, and tries are counted as set', () => {
  const other = make([['q', 'askButtonOption', { question: 'Q', buttons: ['A'], variable: 'v' }], ['o', 'sendText', { text: '{{v}}' }]], [['start', 'next', 'q'], ['q', 'other', 'o']]);
  const session = startRun(other, person, NOW).session as FlowSession;
  assert.deepEqual(advance(session, text('something else'), { flow: other, now: NOW, windowOpen: true }).actions, [{ kind: 'text', text: 'something else' }]);
  const once = make([['q', 'askButtonOption', { question: 'Q', buttons: ['A'], maxAttempts: 1 }]], [['start', 'next', 'q']]);
  assert.equal(advance(startRun(once, person, NOW).session as FlowSession, text('x'), { flow: once, now: NOW, windowOpen: true }).session, null);
});

test('any message, case sensitive keywords and patterns', () => {
  const flow = (trigger: unknown) => make([['a', 'sendText', { text: 'a' }]], [['start', 'next', 'a']], trigger);
  const said = (f: FlowGraph, value: string) => matchGraph([f], { text: value, known: true, typed: true }) !== null;
  assert.ok(said(flow({ type: 'anyMessage' }), 'zzz'));
  const cased = flow({ type: 'keywords', keywords: ['VIP'], caseSensitive: true });
  assert.ok(said(cased, 'a VIP seat') && !said(cased, 'a vip seat'));
  const pattern = flow({ type: 'keywords', keywords: ['order \\d{4}'], regex: true });
  assert.ok(said(pattern, 'Order 1234 please') && !said(pattern, 'order x'));
  assert.ok(!safePattern('(a+)+$') && !safePattern('(a|a)*b') && !safePattern('a*b*c*') && !safePattern('(x)\\1') && safePattern('^hi+$'));
});

test('template values take {{variables}} and $ fields, with a backup for what is empty, and assigning carries its message', () => {
  const flow = make([['t', 'sendTemplate', { templateId: 't1', params: ['$first_name', '$company'], backups: ['', 'your shop'] }], ['h', 'assignToAgent', { assignee: '', mode: 'roundRobin', pool: ['a', 'b'], message: 'Hold on {{name}}' }]], [['start', 'next', 't'], ['t', 'next', 'h']]);
  assert.deepEqual(startRun(flow, { ...person, fields: { first_name: 'Asha' } }, NOW).actions, [
    { kind: 'template', templateId: 't1', params: ['Asha', 'your shop'] },
    { kind: 'text', text: 'Hold on Asha Rao' },
    { kind: 'assign', assignee: '', mode: 'roundRobin', pool: ['a', 'b'] },
  ]);
});

test('a template button flow needs a branch that exists, and a step has a failed output only when asked', () => {
  const flow = make([['a', 'sendText', { text: 'a' }]], [], { type: 'templateButton' });
  assert.ok(validateFlow(flow, { templates: [], groups: [] }).some((p) => p.includes('Choose at least one template button')));
  assert.deepEqual(portsOf({ type: 'sendText', config: {} }).map((p) => p.id), ['next']);
  assert.deepEqual(portsOf({ type: 'sendText', config: { continueOnFail: true } }).map((p) => p.id), ['next', 'failed']);
});

test('the web address refuses a wrong token, a bad body and too many calls', () => {
  assert.ok(tokenMatches('secret-token', hashHookToken('secret-token')));
  assert.ok(!tokenMatches('secret-tokeN', hashHookToken('secret-token')) && !tokenMatches('', undefined));
  assert.deepEqual(readHookBody({ phone: '+91 98000 00001', variables: { order: 7 } }), { phone: '919800000001', variables: { order: '7' } });
  for (const bad of [{}, { phone: '12' }, { phone: '919800000001', variables: { name: 'x' } }, { phone: '919800000001', variables: { a: {} } }]) assert.equal(readHookBody(bad), null);
  for (let i = 0; i < HOOK_PER_MINUTE; i++) assert.ok(takeHookCall('t:rate', NOW));
  assert.ok(!takeHookCall('t:rate', NOW) && takeHookCall('t:rate', NOW + 60_000));
});
