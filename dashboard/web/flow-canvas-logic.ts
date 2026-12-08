/**
 * The pure part of the flow builder: where things are on the canvas (node sizes, port positions, the curve of a connection), moving and
 * zooming the view, finding what is under the pointer, and every edit of the graph as a function that returns a new graph. No DOM here, so
 * all of it is tested (flow-canvas-logic.test.ts); flow-builder.ts draws it and passes the pointer in.
 */
import { portsOf, type FlowGraphData, type GraphEdge, type GraphNode, type GraphTrigger, type NodeType } from '../shared/flow-graph.ts';

export interface Point {
  x: number;
  y: number;
}
export interface View {
  /** Where the world's origin is on the screen, in screen pixels. */
  x: number;
  y: number;
  zoom: number;
}

export const NODE_WIDTH = 190;
/** The title block (name, type id, one line of summary). */
export const NODE_HEADER = 64;
export const PORT_ROW = 26;
export const NODE_FOOT = 8;
export const MIN_ZOOM = 0.3;
export const MAX_ZOOM = 2;
export const GRID = 20;
export const PORT_HIT = 14;

export type Group = 'send' | 'ask' | 'utility';
export interface NodeMeta {
  title: string;
  group: Group | 'start';
  /** A short mark for the small square on the card. */
  mark: string;
  /** What the step does, for the palette and the panel. */
  hint: string;
}

export const NODE_META: Record<NodeType, NodeMeta> = {
  start: { title: 'Start', group: 'start', mark: 'S', hint: 'Where a conversation begins.' },
  sendText: { title: 'Send Text', group: 'send', mark: 'Tx', hint: 'Send a message.' },
  sendButtons: { title: 'Send Buttons', group: 'send', mark: 'Bt', hint: 'Send a message with up to three buttons.' },
  sendTemplate: { title: 'Send Template', group: 'send', mark: 'Tp', hint: 'Send an approved template, even after 24 hours.' },
  askText: { title: 'Ask Text', group: 'ask', mark: 'Ab', hint: 'Ask a question and keep the answer.' },
  askNumber: { title: 'Ask Number', group: 'ask', mark: '12', hint: 'Ask for a number.' },
  askEmail: { title: 'Ask Email', group: 'ask', mark: '@', hint: 'Ask for an email address.' },
  askPhone: { title: 'Ask Phone', group: 'ask', mark: 'Ph', hint: 'Ask for a phone number.' },
  askButtonOption: { title: 'Ask Button Option', group: 'ask', mark: 'Op', hint: 'Ask a question with buttons to choose from.' },
  condition: { title: 'Condition', group: 'utility', mark: '?', hint: 'Go one way or the other by a variable.' },
  setVariable: { title: 'Set Variable', group: 'utility', mark: '=', hint: 'Keep a value for later.' },
  delay: { title: 'Delay', group: 'utility', mark: 'Dl', hint: 'Wait, then carry on.' },
  updateContact: { title: 'Update Contact', group: 'utility', mark: 'Uc', hint: 'Add to a group or set the name.' },
  assignToAgent: { title: 'Assign to Agent', group: 'utility', mark: 'Ag', hint: 'Give the chat to a person on the team.' },
  jumpTo: { title: 'Jump To', group: 'utility', mark: 'Jp', hint: 'Go to another step.' },
  end: { title: 'End', group: 'utility', mark: 'En', hint: 'Finish the conversation.' },
  httpRequest: { title: 'Web Request', group: 'utility', mark: 'Wr', hint: 'Call a web address and keep parts of the answer.' },
  sheetsAddRow: { title: 'Add Row to Sheet', group: 'utility', mark: 'Ar', hint: 'Add a line to a Google Sheet.' },
  sheetsLookup: { title: 'Find Row in Sheet', group: 'utility', mark: 'Fr', hint: 'Look for a row in a Google Sheet and keep what you find.' },
};

export const GROUPS: ReadonlyArray<{ id: Group; label: string; types: readonly NodeType[] }> = [
  { id: 'send', label: 'Send a message', types: ['sendText', 'sendButtons', 'sendTemplate'] },
  { id: 'ask', label: 'Ask Questions', types: ['askText', 'askNumber', 'askEmail', 'askPhone', 'askButtonOption'] },
  { id: 'utility', label: 'Utilities', types: ['condition', 'setVariable', 'delay', 'updateContact', 'assignToAgent', 'httpRequest', 'sheetsAddRow', 'sheetsLookup', 'jumpTo', 'end'] },
];

/** The type as Waplify-style shouting snake case: askEmail becomes ASK_EMAIL. */
export const typeId = (type: NodeType): string => type.replace(/([A-Z])/g, '_$1').toUpperCase();

export const triggerLabel = (trigger: GraphTrigger | null): string =>
  !trigger || (trigger.type === 'keywords' && trigger.keywords.length === 0) ? 'NO TRIGGER' : trigger.type === 'newContact' ? 'NEW CONTACT' : `KEYWORD: ${trigger.keywords.join(', ')}`;

const clip = (value: string, max = 34): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);
const cfg = (node: GraphNode, key: string): string => (typeof node.config[key] === 'string' ? (node.config[key] as string) : '');

/** One line telling what a step does, shown on its card. */
export function summaryOf(node: GraphNode): string {
  switch (node.type) {
    case 'start':
      return 'Double-click to configure';
    case 'sendText':
      return clip(cfg(node, 'text') || 'No message yet');
    case 'sendButtons':
      return clip(cfg(node, 'text') || 'No message yet');
    case 'sendTemplate':
      return cfg(node, 'templateId') ? 'Approved template' : 'No template chosen';
    case 'askText':
    case 'askNumber':
    case 'askEmail':
    case 'askPhone':
    case 'askButtonOption':
      return clip(cfg(node, 'question') || 'No question yet');
    case 'condition':
      return cfg(node, 'variable') ? clip(`${cfg(node, 'variable')} ${cfg(node, 'op')} ${cfg(node, 'value')}`.trim()) : 'No variable yet';
    case 'setVariable':
      return cfg(node, 'name') ? clip(`${cfg(node, 'name')} = ${cfg(node, 'value')}`) : 'No variable yet';
    case 'delay':
      return `Wait ${typeof node.config['minutes'] === 'number' ? node.config['minutes'] : 0} min`;
    case 'updateContact':
      return clip([cfg(node, 'addToGroup') && `Group: ${cfg(node, 'addToGroup')}`, cfg(node, 'name') && `Name: ${cfg(node, 'name')}`].filter(Boolean).join(', ') || 'Nothing to change yet');
    case 'assignToAgent':
      return clip(cfg(node, 'assignee') || 'No person yet');
    case 'jumpTo':
      return cfg(node, 'nodeId') ? `Go to ${clip(cfg(node, 'nodeId'), 20)}` : 'No step chosen';
    case 'end':
      return 'The conversation ends';
    case 'httpRequest':
      return cfg(node, 'url') ? clip(`${cfg(node, 'method') || 'GET'} ${cfg(node, 'url').replace(/^https:\/\//, '')}`) : 'No web address yet';
    case 'sheetsAddRow':
      return cfg(node, 'spreadsheetId') ? clip(`Row to ${cfg(node, 'sheet') || 'the sheet'}`) : 'No sheet chosen';
    case 'sheetsLookup':
      return cfg(node, 'spreadsheetId') ? clip(`Look in column ${cfg(node, 'column') || '?'} of ${cfg(node, 'sheet') || 'the sheet'}`) : 'No sheet chosen';
  }
}

/* ───────────────────────── geometry ───────────────────────── */

export const portRows = (node: Pick<GraphNode, 'type' | 'config'>): number => Math.max(1, portsOf(node).length);
export const nodeHeight = (node: Pick<GraphNode, 'type' | 'config'>): number => NODE_HEADER + portRows(node) * PORT_ROW + NODE_FOOT;

/** Where an output port's dot is, on the card's right edge. */
export function outputPoint(node: GraphNode, portId: string): Point {
  const index = Math.max(0, portsOf(node).findIndex((p) => p.id === portId));
  return { x: node.x + NODE_WIDTH, y: node.y + NODE_HEADER + index * PORT_ROW + PORT_ROW / 2 };
}
/** The input dot: on the left edge, in the middle of the card. */
export const inputPoint = (node: GraphNode): Point => ({ x: node.x, y: node.y + nodeHeight(node) / 2 });

const reach = (from: Point, to: Point): number => Math.max(40, Math.abs(to.x - from.x) / 2);

/** A smooth curve from an output dot to an input dot. */
export function edgePath(from: Point, to: Point): string {
  const d = reach(from, to);
  return `M ${from.x} ${from.y} C ${from.x + d} ${from.y}, ${to.x - d} ${to.y}, ${to.x} ${to.y}`;
}

/** The middle of that curve, where the delete handle sits. */
export function edgeMid(from: Point, to: Point): Point {
  const d = reach(from, to);
  const c1 = { x: from.x + d, y: from.y };
  const c2 = { x: to.x - d, y: to.y };
  const at = (a: number, b: number, c: number, e: number): number => (a + 3 * b + 3 * c + e) / 8;
  return { x: at(from.x, c1.x, c2.x, to.x), y: at(from.y, c1.y, c2.y, to.y) };
}

export const snap = (value: number, grid = GRID): number => Math.round(value / grid) * grid;
export const clampZoom = (zoom: number): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

export const toWorld = (view: View, screen: Point): Point => ({ x: (screen.x - view.x) / view.zoom, y: (screen.y - view.y) / view.zoom });
export const toScreen = (view: View, world: Point): Point => ({ x: world.x * view.zoom + view.x, y: world.y * view.zoom + view.y });

/** Zooms by a factor around a screen point, so the thing under the pointer stays under it. */
export function zoomAt(view: View, screen: Point, factor: number): View {
  const zoom = clampZoom(view.zoom * factor);
  const world = toWorld(view, screen);
  return { zoom, x: screen.x - world.x * zoom, y: screen.y - world.y * zoom };
}

/** A view that shows every step, centred, never zoomed in past 1. */
export function fitView(nodes: readonly GraphNode[], width: number, height: number, padding = 60): View {
  if (nodes.length === 0 || width <= 0 || height <= 0) return { x: 0, y: 0, zoom: 1 };
  const left = Math.min(...nodes.map((n) => n.x));
  const top = Math.min(...nodes.map((n) => n.y));
  const right = Math.max(...nodes.map((n) => n.x + NODE_WIDTH));
  const bottom = Math.max(...nodes.map((n) => n.y + nodeHeight(n)));
  const zoom = clampZoom(Math.min((width - padding * 2) / (right - left), (height - padding * 2) / (bottom - top), 1));
  return { zoom, x: (width - (right - left) * zoom) / 2 - left * zoom, y: (height - (bottom - top) * zoom) / 2 - top * zoom };
}

/* ───────────────────────── what is under the pointer ───────────────────────── */

/** The step whose card contains the world point (the one drawn last wins, as it is on top). */
export function nodeAt(nodes: readonly GraphNode[], p: Point): GraphNode | null {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i] as GraphNode;
    if (p.x >= n.x && p.x <= n.x + NODE_WIDTH && p.y >= n.y && p.y <= n.y + nodeHeight(n)) return n;
  }
  return null;
}

/** The output dot within reach of the point, if any. */
export function outputAt(nodes: readonly GraphNode[], p: Point, radius = PORT_HIT): { node: GraphNode; port: string } | null {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i] as GraphNode;
    for (const port of portsOf(n)) {
      const o = outputPoint(n, port.id);
      if (Math.hypot(o.x - p.x, o.y - p.y) <= radius) return { node: n, port: port.id };
    }
  }
  return null;
}

/** Whether a connection from this output to this step is allowed: no self-connection, nothing goes into Start, the port exists. */
export function canConnect(graph: FlowGraphData, from: string, port: string, to: string): boolean {
  const source = graph.nodes.find((n) => n.id === from);
  const target = graph.nodes.find((n) => n.id === to);
  return Boolean(source && target && from !== to && target.type !== 'start' && portsOf(source).some((p) => p.id === port));
}

/* ───────────────────────── editing ───────────────────────── */

export function defaultConfig(type: NodeType): Record<string, unknown> {
  switch (type) {
    case 'sendText':
      return { text: '' };
    case 'sendButtons':
      return { text: '', buttons: ['Option 1', 'Option 2'] };
    case 'sendTemplate':
      return { templateId: '', params: [] };
    case 'askText':
      return { question: '', variable: '', retryText: '' };
    case 'askNumber':
    case 'askEmail':
    case 'askPhone':
      return { question: '', variable: '', retryText: 'Sorry, that does not look right. Please try again.' };
    case 'askButtonOption':
      return { question: '', buttons: ['Option 1', 'Option 2'], variable: '' };
    case 'condition':
      return { variable: '', op: 'equals', value: '' };
    case 'setVariable':
      return { name: '', value: '' };
    case 'delay':
      return { minutes: 5 };
    case 'updateContact':
      return { addToGroup: '', name: '' };
    case 'assignToAgent':
      return { assignee: '' };
    case 'jumpTo':
      return { nodeId: '' };
    default:
      return {};
  }
}

export function newNodeId(graph: FlowGraphData, type: NodeType): string {
  const ids = new Set(graph.nodes.map((n) => n.id));
  for (let i = 1; ; i++) {
    const id = `${type}-${i}`;
    if (!ids.has(id)) return id;
  }
}

const dropDeadEdges = (graph: FlowGraphData): FlowGraphData => ({
  ...graph,
  edges: graph.edges.filter((e) => {
    const source = graph.nodes.find((n) => n.id === e.from);
    return source !== undefined && graph.nodes.some((n) => n.id === e.to) && portsOf(source).some((p) => p.id === e.fromPort);
  }),
});

/** Adds a step with its starting settings. There is only one Start; the number of steps is capped by the caller. */
export function addNode(graph: FlowGraphData, type: NodeType, x: number, y: number): { graph: FlowGraphData; id: string } {
  const id = newNodeId(graph, type);
  return { graph: { ...graph, nodes: [...graph.nodes, { id, type, x: snap(x), y: snap(y), config: defaultConfig(type) }] }, id };
}

export const moveNode = (graph: FlowGraphData, id: string, x: number, y: number): FlowGraphData => ({ ...graph, nodes: graph.nodes.map((n) => (n.id === id ? { ...n, x, y } : n)) });

export const setConfig = (graph: FlowGraphData, id: string, config: Record<string, unknown>): FlowGraphData =>
  dropDeadEdges({ ...graph, nodes: graph.nodes.map((n) => (n.id === id ? { ...n, config } : n)) });

/** Removes a step and every connection to or from it; a Jump To that pointed at it is left pointing at nothing. Start cannot be removed. */
export function removeNode(graph: FlowGraphData, id: string): FlowGraphData {
  if (graph.nodes.find((n) => n.id === id)?.type === 'start') return graph;
  return {
    ...graph,
    nodes: graph.nodes.filter((n) => n.id !== id).map((n) => (n.type === 'jumpTo' && n.config['nodeId'] === id ? { ...n, config: { ...n.config, nodeId: '' } } : n)),
    edges: graph.edges.filter((e) => e.from !== id && e.to !== id),
  };
}

/** Joins an output to a step. An output has one connection, so a new one replaces the old; a step's input can take many. */
export function connect(graph: FlowGraphData, from: string, port: string, to: string): FlowGraphData {
  if (!canConnect(graph, from, port, to)) return graph;
  return { ...graph, edges: [...graph.edges.filter((e) => !(e.from === from && e.fromPort === port)), { from, fromPort: port, to }] };
}

export const disconnect = (graph: FlowGraphData, from: string, port: string): FlowGraphData => ({ ...graph, edges: graph.edges.filter((e) => !(e.from === from && e.fromPort === port)) });

/** Takes away a button and its connection; the connections of the buttons after it keep their buttons. */
export function removeButton(graph: FlowGraphData, id: string, index: number): FlowGraphData {
  const node = graph.nodes.find((n) => n.id === id);
  const buttons = Array.isArray(node?.config['buttons']) ? (node?.config['buttons'] as unknown[]) : [];
  if (!node || index < 0 || index >= buttons.length) return graph;
  const edges = graph.edges.flatMap((e): GraphEdge[] => {
    const match = e.from === id ? /^btn(\d+)$/.exec(e.fromPort) : null;
    if (!match) return [e];
    const at = Number(match[1]);
    return at === index ? [] : [at > index ? { ...e, fromPort: `btn${at - 1}` } : e];
  });
  return { ...graph, nodes: graph.nodes.map((n) => (n.id === id ? { ...n, config: { ...n.config, buttons: buttons.filter((_b, i) => i !== index) } } : n)), edges };
}

export function duplicateNode(graph: FlowGraphData, id: string): { graph: FlowGraphData; id: string | null } {
  const node = graph.nodes.find((n) => n.id === id);
  if (!node || node.type === 'start') return { graph, id: null };
  const copy = newNodeId(graph, node.type);
  return { graph: { ...graph, nodes: [...graph.nodes, { ...node, id: copy, x: node.x + 40, y: node.y + 40, config: JSON.parse(JSON.stringify(node.config)) as Record<string, unknown> }] }, id: copy };
}

export const setTrigger = (graph: FlowGraphData, trigger: GraphTrigger | null): FlowGraphData => ({ ...graph, trigger });

/** Steps laid out in columns by how far they are from Start (left to right), each column top to bottom; steps nothing leads to go in a last column. */
export function autoLayout(graph: FlowGraphData): FlowGraphData {
  const start = graph.nodes.find((n) => n.type === 'start');
  const depth = new Map<string, number>();
  if (start) {
    depth.set(start.id, 0);
    const queue = [start.id];
    while (queue.length) {
      const id = queue.shift() as string;
      for (const e of graph.edges) {
        if (e.from === id && !depth.has(e.to)) {
          depth.set(e.to, (depth.get(id) ?? 0) + 1);
          queue.push(e.to);
        }
      }
    }
  }
  const last = Math.max(0, ...depth.values()) + 1;
  const columns = new Map<number, GraphNode[]>();
  for (const n of graph.nodes) columns.set(depth.get(n.id) ?? last, [...(columns.get(depth.get(n.id) ?? last) ?? []), n]);
  const placed = new Map<string, Point>();
  for (const [column, members] of columns) {
    let y = 60;
    for (const n of [...members].sort((a, b) => a.y - b.y || a.id.localeCompare(b.id))) {
      placed.set(n.id, { x: 60 + column * 280, y });
      y += nodeHeight(n) + 40;
    }
  }
  return { ...graph, nodes: graph.nodes.map((n) => ({ ...n, ...(placed.get(n.id) ?? {}) })) };
}
