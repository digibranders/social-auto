import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FlowGraphData, GraphNode } from '../shared/flow-graph.ts';
import {
  NODE_HEADER, NODE_WIDTH, PORT_ROW, addNode, autoLayout, canConnect, connect, defaultConfig, disconnect, duplicateNode, edgeMid, edgePath, fitView, inputPoint, moveNode, nodeAt, nodeHeight,
  outputAt, outputPoint, removeButton, removeNode, setConfig, snap, summaryOf, toScreen, toWorld, triggerLabel, typeId, zoomAt,
} from './flow-canvas-logic.ts';

const node = (id: string, type: GraphNode['type'], x = 0, y = 0, config: Record<string, unknown> = {}): GraphNode => ({ id, type, x, y, config });
const graph = (nodes: GraphNode[], edges: FlowGraphData['edges'] = []): FlowGraphData => ({ name: 'T', trigger: null, nodes, edges });
const base = (): FlowGraphData => graph([node('start', 'start'), node('q', 'sendButtons', 300, 0, { text: 'Q', buttons: ['A', 'B'] }), node('a', 'sendText', 600, 0, { text: 'a' }), node('b', 'sendText', 600, 100, { text: 'b' })], [{ from: 'start', fromPort: 'next', to: 'q' }, { from: 'q', fromPort: 'btn0', to: 'a' }, { from: 'q', fromPort: 'btn1', to: 'b' }]);

test('a card is as tall as its title block plus one row per output; ports sit on the right edge, the input in the middle of the left', () => {
  const q = node('q', 'sendButtons', 100, 200, { buttons: ['A', 'B'] });
  assert.equal(nodeHeight(q), NODE_HEADER + 2 * PORT_ROW + 8);
  assert.deepEqual(outputPoint(q, 'btn1'), { x: 100 + NODE_WIDTH, y: 200 + NODE_HEADER + PORT_ROW + PORT_ROW / 2 });
  assert.deepEqual(inputPoint(q), { x: 100, y: 200 + nodeHeight(q) / 2 });
  assert.equal(nodeHeight(node('e', 'end')), NODE_HEADER + PORT_ROW + 8, 'a card with no outputs keeps one row of room');
});

test('a connection is a smooth curve with its middle between the ends', () => {
  const path = edgePath({ x: 0, y: 0 }, { x: 200, y: 100 });
  assert.match(path, /^M 0 0 C 100 0, 100 100, 200 100$/);
  assert.deepEqual(edgeMid({ x: 0, y: 0 }, { x: 200, y: 100 }), { x: 100, y: 50 });
  assert.match(edgePath({ x: 200, y: 0 }, { x: 0, y: 0 }), /^M 200 0 C 300 0, -100 0, 0 0$/, 'going backwards still leaves to the right and enters from the left');
});

test('zooming keeps the point under the pointer still, within the limits; screen and world convert back and forth', () => {
  const view = { x: 40, y: 20, zoom: 1 };
  const p = { x: 300, y: 200 };
  const zoomed = zoomAt(view, p, 1.5);
  assert.equal(zoomed.zoom, 1.5);
  assert.deepEqual(toWorld(zoomed, p), toWorld(view, p));
  assert.equal(zoomAt(view, p, 100).zoom, 2);
  assert.equal(zoomAt(view, p, 0.001).zoom, 0.3);
  assert.deepEqual(toScreen(zoomed, toWorld(zoomed, { x: 7, y: 9 })), { x: 7, y: 9 });
});

test('fit shows every step centred and never zooms in past 1', () => {
  const v = fitView(base().nodes, 1200, 600);
  assert.ok(v.zoom <= 1 && v.zoom >= 0.3);
  const corner = toScreen(v, { x: 600 + NODE_WIDTH, y: 100 + nodeHeight(node('b', 'sendText')) });
  assert.ok(corner.x <= 1200 && corner.y <= 600);
  const tiny = fitView([node('s', 'start')], 1200, 800);
  assert.equal(tiny.zoom, 1);
  assert.deepEqual(fitView([], 100, 100), { x: 0, y: 0, zoom: 1 });
});

test('hit testing finds the card, and the output dot, under a point', () => {
  const nodes = base().nodes;
  assert.equal(nodeAt(nodes, { x: 310, y: 10 })?.id, 'q');
  assert.equal(nodeAt(nodes, { x: 1000, y: 10 }), null);
  const dot = outputPoint(nodes[1] as GraphNode, 'btn1');
  assert.deepEqual(outputAt(nodes, { x: dot.x + 3, y: dot.y - 2 }), { node: nodes[1], port: 'btn1' });
  assert.equal(outputAt(nodes, { x: dot.x + 60, y: dot.y }), null);
  const overlap = [node('under', 'end', 0, 0), node('over', 'end', 20, 20)];
  assert.equal(nodeAt(overlap, { x: 30, y: 30 })?.id, 'over', 'the one drawn last is on top');
});

test('connecting: one connection per output (the new one replaces), many into one input, never to itself or into Start or from a port that is not there', () => {
  const g = base();
  assert.equal(canConnect(g, 'q', 'btn0', 'q'), false);
  assert.equal(canConnect(g, 'q', 'btn0', 'start'), false);
  assert.equal(canConnect(g, 'q', 'btn7', 'a'), false);
  assert.equal(canConnect(g, 'ghost', 'next', 'a'), false);
  const replaced = connect(g, 'q', 'btn0', 'b');
  assert.deepEqual(replaced.edges.filter((e) => e.from === 'q' && e.fromPort === 'btn0'), [{ from: 'q', fromPort: 'btn0', to: 'b' }]);
  assert.equal(replaced.edges.length, 3);
  assert.equal(replaced.edges.filter((e) => e.to === 'b').length, 2, 'two outputs may share an input');
  assert.equal(connect(g, 'q', 'btn0', 'q'), g, 'a refused connection changes nothing');
  assert.equal(disconnect(g, 'q', 'btn0').edges.length, 2);
});

test('adding makes a step with starting settings and a fresh id, snapped to the grid; moving only moves', () => {
  const g = base();
  const added = addNode(g, 'sendText', 133, 247);
  const made = added.graph.nodes.at(-1) as GraphNode;
  assert.deepEqual([made.id, made.x, made.y, made.config], ['sendText-1', 140, 240, { text: '' }]);
  assert.equal(addNode(added.graph, 'sendText', 0, 0).id, 'sendText-2');
  assert.equal(g.nodes.length, 4, 'the old graph is untouched');
  assert.equal(snap(29), 20);
  assert.deepEqual(moveNode(g, 'a', 1, 2).nodes.find((n) => n.id === 'a'), node('a', 'sendText', 1, 2, { text: 'a' }));
  assert.deepEqual(defaultConfig('delay'), { minutes: 5 });
});

test('removing a step removes its connections and empties a Jump To that pointed at it; Start cannot be removed', () => {
  const g = { ...base(), nodes: [...base().nodes, node('j', 'jumpTo', 0, 300, { nodeId: 'a' })] };
  const out = removeNode(g, 'a');
  assert.equal(out.nodes.some((n) => n.id === 'a'), false);
  assert.deepEqual(out.edges.map((e) => e.to), ['q', 'b']);
  assert.equal(out.nodes.find((n) => n.id === 'j')?.config['nodeId'], '');
  assert.equal(removeNode(g, 'start'), g);
});

test('changing settings drops the connections of outputs that no longer exist; removing a button keeps the others on their own buttons', () => {
  const g = base();
  assert.deepEqual(setConfig(g, 'q', { text: 'Q', buttons: ['A'] }).edges.map((e) => e.fromPort), ['next', 'btn0']);
  assert.deepEqual(setConfig(g, 'q', { text: 'Q2', buttons: ['A', 'B'] }).edges.length, 3, 'renaming keeps them');
  const three = { ...g, nodes: g.nodes.map((n) => (n.id === 'q' ? { ...n, config: { text: 'Q', buttons: ['A', 'B', 'C'] } } : n)), edges: [...g.edges, { from: 'q', fromPort: 'btn2', to: 'a' }] };
  const less = removeButton(three, 'q', 1);
  assert.deepEqual(less.nodes.find((n) => n.id === 'q')?.config['buttons'], ['A', 'C']);
  assert.deepEqual(less.edges.filter((e) => e.from === 'q').map((e) => [e.fromPort, e.to]), [['btn0', 'a'], ['btn1', 'a']]);
});

test('duplicating copies the settings with a new id and place; Start is not duplicated', () => {
  const g = base();
  const d = duplicateNode(g, 'a');
  const copy = d.graph.nodes.find((n) => n.id === d.id) as GraphNode;
  assert.deepEqual([copy.type, copy.x, copy.y, copy.config], ['sendText', 640, 40, { text: 'a' }]);
  assert.notEqual(copy.config, g.nodes.find((n) => n.id === 'a')?.config);
  assert.equal(duplicateNode(g, 'start').id, null);
});

test('auto-arrange puts steps in columns by distance from Start, with no two cards overlapping, and the lost ones last', () => {
  const g = { ...base(), nodes: [...base().nodes, node('lost', 'end', 5, 5)] };
  const laid = autoLayout(g);
  const at = (id: string) => laid.nodes.find((n) => n.id === id) as GraphNode;
  assert.ok(at('start').x < at('q').x && at('q').x < at('a').x);
  assert.equal(at('a').x, at('b').x);
  assert.ok(at('lost').x > at('a').x);
  for (const a of laid.nodes) for (const b of laid.nodes) if (a.id < b.id && a.x === b.x) assert.ok(a.y + nodeHeight(a) <= b.y || b.y + nodeHeight(b) <= a.y, `${a.id} and ${b.id} overlap`);
});

test('words: type ids, trigger line, one-line summaries', () => {
  assert.equal(typeId('askEmail'), 'ASK_EMAIL');
  assert.equal(typeId('assignToAgent'), 'ASSIGN_TO_AGENT');
  assert.equal(triggerLabel(null), 'NO TRIGGER');
  assert.equal(triggerLabel({ type: 'keywords', keywords: [] }), 'NO TRIGGER');
  assert.equal(triggerLabel({ type: 'keywords', keywords: ['order', 'buy'] }), 'KEYWORD: order, buy');
  assert.equal(triggerLabel({ type: 'newContact' }), 'NEW CONTACT');
  assert.equal(summaryOf(node('a', 'sendText', 0, 0, { text: 'x'.repeat(80) })).length, 34);
  assert.equal(summaryOf(node('d', 'delay', 0, 0, { minutes: 30 })), 'Wait 30 min');
  assert.equal(summaryOf(node('s', 'start')), 'Double-click to configure');
});
