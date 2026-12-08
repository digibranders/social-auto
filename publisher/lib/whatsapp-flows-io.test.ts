import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFlowGraph, portsOf, type FlowGraph } from './whatsapp-flow-model.ts';
import { MAX_STEPS, resumeAfterIo, startRun, validateFlow, type FlowIo } from './whatsapp-flows.ts';

const NOW = Date.parse('2026-12-04T10:00:00Z');
type N = [string, string, Record<string, unknown>?];
type E = [string, string, string];
const make = (nodes: N[], edges: E[]): FlowGraph =>
  parseFlowGraph({
    id: 'f1',
    name: 'Test',
    status: 'active',
    priority: 0,
    trigger: { type: 'keywords', keywords: ['go'] },
    nodes: [{ id: 'start', type: 'start', x: 0, y: 0, config: {} }, ...nodes.map(([id, type, config], i) => ({ id, type, x: i * 10, y: 0, config: config ?? {} }))],
    edges: edges.map(([from, fromPort, to]) => ({ from, fromPort, to })),
  });
const person = { phone: '919800000001', name: 'Asha' };
const ctx = (flow: FlowGraph, windowOpen = true) => ({ flow, now: NOW, windowOpen });

const http = { method: 'GET', url: 'https://api.example.com/orders/{{order}}?by={{name}}', connectionId: 'c1', body: '', saveAs: [{ variable: 'status', path: 'data.status' }] };

test('the new steps have their exits: success and failed, and found, not found and failed', () => {
  assert.deepEqual(portsOf({ type: 'httpRequest', config: {} }).map((p) => [p.id, p.tone]), [['success', 'ok'], ['failed', 'bad']]);
  assert.deepEqual(portsOf({ type: 'sheetsAddRow', config: {} }).map((p) => [p.id, p.tone]), [['success', 'ok'], ['failed', 'bad']]);
  assert.deepEqual(portsOf({ type: 'sheetsLookup', config: {} }).map((p) => [p.id, p.tone]), [['found', 'ok'], ['notFound', 'bad'], ['failed', 'bad']]);
});

test('their settings are read strictly: sizes, the method, the lists', () => {
  const read = (type: string, config: unknown) => () => parseFlowGraph({ id: 'f', name: 'x', nodes: [{ id: 'a', type, x: 0, y: 0, config }], edges: [] });
  assert.throws(read('httpRequest', { method: 'TRACE' }), /method/);
  assert.throws(read('httpRequest', { body: 'x'.repeat(4001) }), /4000/);
  assert.throws(read('httpRequest', { saveAs: Array.from({ length: 6 }, () => ({ variable: 'a', path: 'b' })) }), /at most 5/);
  assert.throws(read('httpRequest', { saveAs: ['nope'] }), /object/);
  assert.throws(read('sheetsAddRow', { values: Array.from({ length: 21 }, () => 'x') }), /at most 20/);
  assert.throws(read('sheetsAddRow', { values: [1] }), /text/);
  assert.throws(read('sheetsLookup', { returns: Array.from({ length: 6 }, () => ({ variable: 'a', column: 'B' })) }), /at most 5/);
  const flow = read('sheetsLookup', { column: ' b ', returns: [{ variable: 'x', column: 'c' }] })();
  assert.equal(flow.nodes[0]?.config['column'], 'B');
  assert.deepEqual(flow.nodes[0]?.config['returns'], [{ variable: 'x', column: 'C' }]);
  assert.equal(read('httpRequest', {})().nodes[0]?.config['method'], 'GET');
});

test('the run stops at a web request with the address filled in, and waits for the answer', () => {
  const flow = make([['m', 'sendText', { text: 'One moment' }], ['h', 'httpRequest', http], ['ok', 'sendText', { text: 'Status {{status}}' }]], [['start', 'next', 'm'], ['m', 'next', 'h'], ['h', 'success', 'ok']]);
  const run = startRun(flow, { ...person }, NOW);
  assert.deepEqual(run.actions, [{ kind: 'text', text: 'One moment' }], 'what came before is sent first');
  assert.equal(run.io?.kind, 'http');
  const io = run.io as Extract<FlowIo, { kind: 'http' }>;
  assert.equal(io.nodeId, 'h');
  assert.equal(io.method, 'GET');
  assert.equal(io.connectionId, 'c1');
  assert.deepEqual(io.saveAs, [{ variable: 'status', path: 'data.status' }]);
  assert.equal(io.url, 'https://api.example.com/orders/?by=Asha');
  assert.equal(io.body, undefined, 'a GET has no body');
});

test('a web request with a variable in the host gives a failure at once, with no address', () => {
  const flow = make([['h', 'httpRequest', { ...http, url: 'https://{{name}}.example.com/' }]], [['start', 'next', 'h']]);
  const io = startRun(flow, person, NOW).io as Extract<FlowIo, { kind: 'http' }>;
  assert.equal(io.url, null);
});

test('a body is filled as JSON text for the methods that have one', () => {
  const flow = make([['h', 'httpRequest', { ...http, method: 'POST', body: '{"name":"{{name}}"}' }]], [['start', 'next', 'h']]);
  const io = startRun(flow, { phone: '1', name: 'A "quoted" name' }, NOW).io as Extract<FlowIo, { kind: 'http' }>;
  assert.deepEqual(JSON.parse(io.body ?? ''), { name: 'A "quoted" name' });
});

test('a good answer keeps the saved values (as text, capped) and takes the success exit', () => {
  const flow = make([['h', 'httpRequest', http], ['ok', 'sendText', { text: 'Status {{status}}' }], ['bad', 'sendText', { text: 'Sorry' }]], [['start', 'next', 'h'], ['h', 'success', 'ok'], ['h', 'failed', 'bad']]);
  const run = startRun(flow, person, NOW);
  const done = resumeAfterIo(run.session!, run.io!, { port: 'success', vars: { status: 'x'.repeat(900), 'bad name': 'nope', __proto__: 'z' } }, ctx(flow));
  assert.deepEqual(done.actions.map((a) => (a.kind === 'text' ? a.text.length : 0)), ['Status '.length + 500]);
  assert.equal(done.ended, 'completed');
});

test('the failed exit is taken on a failure, and a failure with nothing connected ends the run', () => {
  const flow = make([['h', 'httpRequest', http], ['ok', 'sendText', { text: 'fine' }], ['bad', 'sendText', { text: 'Sorry' }]], [['start', 'next', 'h'], ['h', 'success', 'ok'], ['h', 'failed', 'bad']]);
  const run = startRun(flow, person, NOW);
  assert.deepEqual(resumeAfterIo(run.session!, run.io!, { port: 'failed', vars: {} }, ctx(flow)).actions, [{ kind: 'text', text: 'Sorry' }]);
  const open = make([['h', 'httpRequest', http]], [['start', 'next', 'h']]);
  const r2 = startRun(open, person, NOW);
  const end = resumeAfterIo(r2.session!, r2.io!, { port: 'failed', vars: {} }, ctx(open));
  assert.equal(end.session, null);
  assert.equal(end.ended, 'completed');
  const odd = resumeAfterIo(run.session!, run.io!, { port: 'not-a-port', vars: {} }, ctx(flow));
  assert.deepEqual(odd.actions, [{ kind: 'text', text: 'Sorry' }], 'an exit the step does not have is taken as the failed exit');
});

test('a sheet row is built from the cells with variables filled, and the lookup keeps the value to find', () => {
  const flow = make(
    [
      ['a', 'sheetsAddRow', { connectionId: 'g1', spreadsheetId: 'SHEET12345', sheet: 'Leads', values: ['{{name}}', '{{phone}}', 'fixed'] }],
      ['l', 'sheetsLookup', { connectionId: 'g1', spreadsheetId: 'SHEET12345', sheet: 'Leads', column: 'B', value: '{{phone}}', returns: [{ variable: 'city', column: 'C' }] }],
    ],
    [['start', 'next', 'a'], ['a', 'success', 'l']],
  );
  const run = startRun(flow, person, NOW);
  assert.deepEqual(run.io, { kind: 'sheetsAppend', nodeId: 'a', steps: 2, connectionId: 'g1', spreadsheetId: 'SHEET12345', sheet: 'Leads', values: ['Asha', '919800000001', 'fixed'] });
  const next = resumeAfterIo(run.session!, run.io!, { port: 'success', vars: {} }, ctx(flow));
  assert.deepEqual(next.io, { kind: 'sheetsLookup', nodeId: 'l', steps: 3, connectionId: 'g1', spreadsheetId: 'SHEET12345', sheet: 'Leads', column: 'B', value: '919800000001', returns: [{ variable: 'city', column: 'C' }] });
});

test('a lookup has three exits that can all be followed', () => {
  const flow = make(
    [['l', 'sheetsLookup', { connectionId: 'g', spreadsheetId: 'S', sheet: 'T', column: 'A', value: 'x', returns: [] }], ['f', 'sendText', { text: 'found' }], ['n', 'sendText', { text: 'none' }], ['e', 'sendText', { text: 'error' }]],
    [['start', 'next', 'l'], ['l', 'found', 'f'], ['l', 'notFound', 'n'], ['l', 'failed', 'e']],
  );
  const run = startRun(flow, person, NOW);
  for (const [port, said] of [['found', 'found'], ['notFound', 'none'], ['failed', 'error']] as const) {
    assert.deepEqual(resumeAfterIo(run.session!, run.io!, { port, vars: {} }, ctx(flow)).actions, [{ kind: 'text', text: said }]);
  }
});

test('the safety stop of 25 steps counts the steps taken before and after a request', () => {
  const flow = make(
    [['h', 'httpRequest', http], ['v', 'setVariable', { name: 'a', value: '1' }]],
    [['start', 'next', 'h'], ['h', 'success', 'v'], ['h', 'failed', 'v'], ['v', 'next', 'h']],
  );
  let run = startRun(flow, person, NOW);
  let requests = 0;
  while (run.io && requests < 100) {
    requests++;
    run = resumeAfterIo(run.session!, run.io, { port: 'success', vars: {} }, ctx(flow));
  }
  assert.equal(run.ended, 'loop');
  assert.ok(requests <= MAX_STEPS, `${requests} requests before the stop`);
});

test('a request step works whether or not the 24 hours are open', () => {
  const flow = make([['h', 'httpRequest', http]], [['start', 'next', 'h']]);
  assert.equal(startRun(flow, person, NOW, false).io?.kind, 'http');
});

const vctx = (connections: Array<{ id: string; kind: 'googleSheets' | 'httpAuth'; status: 'ok' | 'needsReconnect'; label: string }> | undefined) => ({ templates: [], groups: [], ...(connections ? { connections } : {}) });
const good = { ...http, connectionId: '' };
const sheet = { connectionId: 'g1', spreadsheetId: 'SHEET12345', sheet: 'Leads' };

const problems = (nodes: N[], context = vctx(undefined)): string[] => {
  const edges: E[] = [['start', 'next', nodes[0]![0]]];
  return validateFlow(make(nodes, edges), context).filter((p) => !/exit|output/.test(p));
};

test('the publish check says what is wrong with a web request', () => {
  assert.deepEqual(problems([['h', 'httpRequest', good]]), []);
  assert.match(problems([['h', 'httpRequest', { ...good, url: '' }]]).join(' '), /no web address/);
  assert.match(problems([['h', 'httpRequest', { ...good, url: 'http://a.example.com' }]]).join(' '), /https/);
  assert.match(problems([['h', 'httpRequest', { ...good, url: 'https://{{x}}.example.com' }]]).join(' '), /host name/);
  assert.match(problems([['h', 'httpRequest', { ...good, method: 'POST', body: '{"a": ' }]]).join(' '), /not valid JSON/);
  assert.deepEqual(problems([['h', 'httpRequest', { ...good, method: 'POST', body: '{"a":"{{name}}"}' }]]), []);
  assert.match(problems([['h', 'httpRequest', { ...good, saveAs: [{ variable: '1x', path: 'data.id' }] }]]).join(' '), /not a valid variable name/);
  assert.match(problems([['h', 'httpRequest', { ...good, saveAs: [{ variable: 'x', path: 'a..b' }] }]]).join(' '), /not a valid path/);
  assert.match(problems([['h', 'httpRequest', { ...good, saveAs: [{ variable: 'x', path: '' }] }]]).join(' '), /not a valid path/);
});

test('a saved header must exist, be a saved header, and be usable', () => {
  const withHeader = { ...good, connectionId: 'h1' };
  assert.deepEqual(problems([['h', 'httpRequest', withHeader]], vctx([{ id: 'h1', kind: 'httpAuth', status: 'ok', label: 'Orders' }])), []);
  assert.match(problems([['h', 'httpRequest', withHeader]], vctx([])).join(' '), /does not exist any more/);
  assert.match(problems([['h', 'httpRequest', withHeader]], vctx([{ id: 'h1', kind: 'googleSheets', status: 'ok', label: 'G' }])).join(' '), /saved header/);
});

test('the publish check says what is wrong with the sheet steps, and a connection that needs reconnecting stops publishing', () => {
  const g = (status: 'ok' | 'needsReconnect' = 'ok') => vctx([{ id: 'g1', kind: 'googleSheets', status, label: 'Main' }]);
  assert.deepEqual(problems([['a', 'sheetsAddRow', { ...sheet, values: ['{{name}}'] }]], g()), []);
  assert.match(problems([['a', 'sheetsAddRow', { ...sheet, connectionId: '', values: ['x'] }]], g()).join(' '), /Google account/);
  assert.match(problems([['a', 'sheetsAddRow', { ...sheet, connectionId: 'zz', values: ['x'] }]], g()).join(' '), /does not exist any more/);
  assert.match(problems([['a', 'sheetsAddRow', { ...sheet, values: ['x'] }]], g('needsReconnect')).join(' '), /connected again/);
  assert.match(problems([['a', 'sheetsAddRow', { ...sheet, spreadsheetId: '', values: ['x'] }]], g()).join(' '), /sheet/);
  assert.match(problems([['a', 'sheetsAddRow', { ...sheet, sheet: '', values: ['x'] }]], g()).join(' '), /tab/);
  assert.match(problems([['a', 'sheetsAddRow', { ...sheet, values: [] }]], g()).join(' '), /at least one cell/);
  const lookup = { ...sheet, column: 'B', value: '{{phone}}', returns: [{ variable: 'city', column: 'C' }] };
  assert.deepEqual(problems([['l', 'sheetsLookup', lookup]], g()), []);
  assert.match(problems([['l', 'sheetsLookup', { ...lookup, column: '7' }]], g()).join(' '), /column/);
  assert.match(problems([['l', 'sheetsLookup', { ...lookup, value: '' }]], g()).join(' '), /value to look for/);
  assert.match(problems([['l', 'sheetsLookup', { ...lookup, returns: [{ variable: '9', column: 'C' }] }]], g()).join(' '), /not a valid variable name/);
  assert.match(problems([['l', 'sheetsLookup', { ...lookup, returns: [{ variable: 'x', column: '' }] }]], g()).join(' '), /column/);
});

test('without the list of connections the connection checks are left out, so older callers keep working', () => {
  assert.deepEqual(problems([['a', 'sheetsAddRow', { ...sheet, values: ['x'] }]]), []);
});
