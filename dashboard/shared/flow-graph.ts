/**
 * A visual WhatsApp flow as the dashboard reads it: the step types, the outputs each has, and a strict reader for what the publisher
 * sends. This mirrors publisher/lib/whatsapp-flow-model.ts (the publisher is the authority and checks everything again on save).
 */

export const NODE_TYPES = ['start', 'sendText', 'sendButtons', 'sendTemplate', 'askText', 'askNumber', 'askEmail', 'askPhone', 'askButtonOption', 'condition', 'setVariable', 'delay', 'updateContact', 'assignToAgent', 'jumpTo', 'end', 'httpRequest', 'sheetsAddRow', 'sheetsLookup'] as const;
export type NodeType = (typeof NODE_TYPES)[number];

export const CONDITION_OPS = ['equals', 'notEquals', 'contains', 'isEmpty', 'greaterThan', 'lessThan'] as const;
export type ConditionOp = (typeof CONDITION_OPS)[number];

export interface GraphNode {
  id: string;
  type: NodeType;
  x: number;
  y: number;
  config: Record<string, unknown>;
}

export interface GraphEdge {
  from: string;
  fromPort: string;
  to: string;
}

export type GraphTrigger = { type: 'keywords'; keywords: string[] } | { type: 'newContact' };
export type FlowStatus = 'draft' | 'active' | 'archived';

export interface FlowGraphData {
  name: string;
  trigger: GraphTrigger | null;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface CrmFlowGraph extends FlowGraphData {
  id: string;
  status: FlowStatus;
  priority: number;
  /** How many people are in the flow right now. */
  sessions: number;
}

export interface Port {
  id: string;
  label: string;
  tone: 'ok' | 'bad';
  /** Must lead somewhere before the flow can go live. */
  branch: boolean;
}

export const MAX_NODES = 60;
export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export const MAX_SAVE_ANSWERS = 5;
export const MAX_SHEET_VALUES = 20;
export const MAX_HTTP_BODY = 4000;
export const MAX_BUTTONS = 3;
export const MAX_BUTTON_LENGTH = 20;

const buttonPorts = (buttons: unknown): Port[] =>
  (Array.isArray(buttons) ? buttons : []).map((title, index) => ({ id: `btn${index}`, label: typeof title === 'string' && title.trim() ? title.trim() : `Button ${index + 1}`, tone: 'ok', branch: true }));

/** The outputs a step has, in the order they are drawn. */
export function portsOf(node: Pick<GraphNode, 'type' | 'config'>): Port[] {
  switch (node.type) {
    case 'sendButtons':
      return buttonPorts(node.config['buttons']);
    case 'askButtonOption':
      return [...buttonPorts(node.config['buttons']), { id: 'invalid', label: 'invalid', tone: 'bad', branch: false }];
    case 'askText':
    case 'askNumber':
    case 'askEmail':
    case 'askPhone':
      return [
        { id: 'success', label: 'success', tone: 'ok', branch: false },
        { id: 'invalid', label: 'invalid', tone: 'bad', branch: false },
      ];
    case 'condition':
      return [
        { id: 'true', label: 'true', tone: 'ok', branch: true },
        { id: 'false', label: 'false', tone: 'bad', branch: true },
      ];
    case 'httpRequest':
    case 'sheetsAddRow':
      return [
        { id: 'success', label: 'success', tone: 'ok', branch: false },
        { id: 'failed', label: 'failed', tone: 'bad', branch: false },
      ];
    case 'sheetsLookup':
      return [
        { id: 'found', label: 'found', tone: 'ok', branch: false },
        { id: 'notFound', label: 'not found', tone: 'bad', branch: false },
        { id: 'failed', label: 'failed', tone: 'bad', branch: false },
      ];
    case 'jumpTo':
    case 'end':
      return [];
    default:
      return [{ id: 'next', label: 'next', tone: 'ok', branch: false }];
  }
}

const object = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function readTrigger(raw: unknown): GraphTrigger | null {
  const t = object(raw);
  if (t['type'] === 'newContact') return { type: 'newContact' };
  return t['type'] === 'keywords' ? { type: 'keywords', keywords: strings(t['keywords']) } : null;
}

/** One flow, or null when any part of it is not understood (so the page never draws something it cannot save back safely). */
export function parseFlowGraph(raw: unknown, sessions: number): CrmFlowGraph | null {
  const f = object(raw);
  if (typeof f['id'] !== 'string' || !f['id'] || typeof f['name'] !== 'string' || !f['name'] || !Array.isArray(f['nodes']) || !Array.isArray(f['edges'])) return null;
  const ids = new Set<string>();
  const nodes: GraphNode[] = [];
  for (const entry of f['nodes']) {
    const n = object(entry);
    const type = NODE_TYPES.find((t) => t === n['type']);
    if (!type || typeof n['id'] !== 'string' || ids.has(n['id']) || typeof n['x'] !== 'number' || typeof n['y'] !== 'number') return null;
    ids.add(n['id']);
    nodes.push({ id: n['id'], type, x: n['x'], y: n['y'], config: object(n['config']) });
  }
  const edges: GraphEdge[] = [];
  for (const entry of f['edges']) {
    const e = object(entry);
    if (typeof e['from'] !== 'string' || typeof e['fromPort'] !== 'string' || typeof e['to'] !== 'string' || !ids.has(e['from']) || !ids.has(e['to'])) return null;
    edges.push({ from: e['from'], fromPort: e['fromPort'], to: e['to'] });
  }
  const status: FlowStatus = f['status'] === 'active' || f['status'] === 'archived' ? f['status'] : 'draft';
  return { id: f['id'], name: f['name'], status, trigger: readTrigger(f['trigger']), nodes, edges, priority: typeof f['priority'] === 'number' ? f['priority'] : 0, sessions };
}
