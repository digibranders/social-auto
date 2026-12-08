import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFlowGraph, portsOf } from './flow-graph.ts';

const start = { id: 'start', type: 'start', x: 0, y: 0, config: {} };

test('outputs: one per button, success and invalid for asks, true and false for conditions, none for end', () => {
  const ids = (type: string, config: Record<string, unknown> = {}) => portsOf({ type: type as never, config }).map((p) => p.id);
  assert.deepEqual(ids('sendButtons', { buttons: ['A', 'B'] }), ['btn0', 'btn1']);
  assert.deepEqual(ids('askButtonOption', { buttons: ['A'] }), ['btn0', 'invalid']);
  assert.deepEqual(ids('askPhone'), ['success', 'invalid']);
  assert.deepEqual(ids('condition'), ['true', 'false']);
  assert.deepEqual(ids('delay'), ['next']);
  assert.deepEqual(ids('jumpTo'), []);
  assert.equal(portsOf({ type: 'sendButtons', config: { buttons: ['  ', 'Yes'] } })[0]?.label, 'Button 1', 'an empty button still has a label');
});

test('a flow is read strictly: an unknown step, a duplicate id or a dangling connection makes the whole flow unreadable', () => {
  const ok = { id: 'f', name: 'Order', status: 'active', priority: 3, trigger: { type: 'newContact' }, nodes: [start, { id: 'a', type: 'end', x: 1, y: 2 }], edges: [{ from: 'start', fromPort: 'next', to: 'a' }] };
  const read = parseFlowGraph(ok, 4);
  assert.deepEqual([read?.status, read?.priority, read?.sessions, read?.trigger], ['active', 3, 4, { type: 'newContact' }]);
  assert.equal(parseFlowGraph({ ...ok, nodes: [start, { id: 'a', type: 'rocket', x: 0, y: 0 }] }, 0), null);
  assert.equal(parseFlowGraph({ ...ok, nodes: [start, start] }, 0), null);
  assert.equal(parseFlowGraph({ ...ok, edges: [{ from: 'start', fromPort: 'next', to: 'gone' }] }, 0), null);
  assert.equal(parseFlowGraph({ ...ok, name: '' }, 0), null);
  assert.equal(parseFlowGraph('nope', 0), null);
  assert.equal(parseFlowGraph({ ...ok, trigger: 'bad' }, 0)?.trigger, null);
});

test('the connector steps have their own outputs: success and failed, or found, not found and failed', () => {
  const ids = (type: string) => portsOf({ type: type as never, config: {} }).map((p) => [p.id, p.tone, p.branch]);
  assert.deepEqual(ids('httpRequest'), [['success', 'ok', false], ['failed', 'bad', false]]);
  assert.deepEqual(ids('sheetsAddRow'), [['success', 'ok', false], ['failed', 'bad', false]]);
  assert.deepEqual(ids('sheetsLookup'), [['found', 'ok', false], ['notFound', 'bad', false], ['failed', 'bad', false]]);
  const flow = { id: 'f', name: 'Lookup', status: 'draft', priority: 0, trigger: null, nodes: [start, { id: 'a', type: 'sheetsLookup', x: 0, y: 0, config: {} }, { id: 'b', type: 'end', x: 0, y: 0 }], edges: [{ from: 'a', fromPort: 'notFound', to: 'b' }] };
  assert.equal(parseFlowGraph(flow, 0)?.edges.length, 1, 'a flow using the new steps is read');
});
