/**
 * The shape of a visual WhatsApp flow (a graph of steps the team draws in the dashboard) and how it is read back strictly.
 *
 * A flow is kept in the client's CRM document under `flowGraphs`. Nothing here sends anything or touches storage: it is the vocabulary
 * (node types, their output ports, the limits) shared by the checks (whatsapp-flow-validate.ts), the engine (whatsapp-flows.ts) and the
 * API (whatsapp-flow-edit.ts).
 *
 * A draft may be incomplete (an empty message, a button with no words), so reading checks only the SHAPE and the size limits. Whether a
 * flow is complete enough to answer real people is the job of validateFlow, which publishing requires.
 */

export const MAX_FLOW_GRAPHS = 30;
export const MAX_FLOW_NODES = 60;
export const MAX_FLOW_EDGES = 200;
export const MAX_FLOW_TEXT = 1024;
export const MAX_FLOW_KEYWORDS = 20;
export const MAX_KEYWORD_LENGTH = 40;
export const MAX_BUTTON_LENGTH = 20;
export const MAX_FLOW_NAME = 80;
export const MIN_DELAY_MINUTES = 1;
export const MAX_DELAY_MINUTES = 1440;

export const NODE_TYPES = [
  'start',
  'sendText',
  'sendButtons',
  'sendTemplate',
  'askText',
  'askNumber',
  'askEmail',
  'askPhone',
  'askButtonOption',
  'condition',
  'setVariable',
  'delay',
  'updateContact',
  'assignToAgent',
  'httpRequest',
  'sheetsAddRow',
  'sheetsLookup',
  'jumpTo',
  'end',
] as const;
export type NodeType = (typeof NODE_TYPES)[number];

export const CONDITION_OPS = ['equals', 'notEquals', 'contains', 'isEmpty', 'greaterThan', 'lessThan'] as const;
export type ConditionOp = (typeof CONDITION_OPS)[number];

/** The words each node type shows as its title. */
export const NODE_TITLES: Record<NodeType, string> = {
  start: 'Start',
  sendText: 'Send Text',
  sendButtons: 'Send Buttons',
  sendTemplate: 'Send Template',
  askText: 'Ask Text',
  askNumber: 'Ask Number',
  askEmail: 'Ask Email',
  askPhone: 'Ask Phone',
  askButtonOption: 'Ask Button Option',
  condition: 'Condition',
  setVariable: 'Set Variable',
  delay: 'Delay',
  updateContact: 'Update Contact',
  assignToAgent: 'Assign to Agent',
  httpRequest: 'Web Request',
  sheetsAddRow: 'Add Row to Sheet',
  sheetsLookup: 'Find Row in Sheet',
  jumpTo: 'Jump To',
  end: 'End',
};

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];
export const MAX_HTTP_BODY = 4000;
export const MAX_SAVE_ANSWERS = 5;
export const MAX_SHEET_VALUES = 20;
export const MAX_SHEET_RETURNS = 5;
/** A part of a web answer kept in a variable, found by a path such as data.id. */
export interface SaveAnswer {
  variable: string;
  path: string;
}
/** A cell of a found row kept in a variable. */
export interface SheetReturn {
  variable: string;
  column: string;
}

export type AskKind = 'askText' | 'askNumber' | 'askEmail' | 'askPhone';
export const ASK_TYPES: readonly AskKind[] = ['askText', 'askNumber', 'askEmail', 'askPhone'];
export const isAskType = (type: NodeType): type is AskKind => (ASK_TYPES as readonly string[]).includes(type);

export type FlowNodeConfig =
  | { type: 'start' }
  | { type: 'sendText'; text: string }
  | { type: 'sendButtons'; text: string; buttons: string[] }
  | { type: 'sendTemplate'; templateId: string; params: string[] }
  | { type: AskKind; question: string; variable: string; retryText: string }
  | { type: 'askButtonOption'; question: string; buttons: string[]; variable: string }
  | { type: 'condition'; variable: string; op: ConditionOp; value: string }
  | { type: 'setVariable'; name: string; value: string }
  | { type: 'delay'; minutes: number }
  | { type: 'updateContact'; addToGroup: string; name: string }
  | { type: 'assignToAgent'; assignee: string }
  | { type: 'httpRequest'; method: HttpMethod; url: string; connectionId: string; body: string; saveAs: SaveAnswer[] }
  | { type: 'sheetsAddRow'; connectionId: string; spreadsheetId: string; sheet: string; values: string[] }
  | { type: 'sheetsLookup'; connectionId: string; spreadsheetId: string; sheet: string; column: string; value: string; returns: SheetReturn[] }
  | { type: 'jumpTo'; nodeId: string }
  | { type: 'end' };

/** A step as stored: its place on the canvas and its settings (the settings are in `config`, whose `type` always equals `type`). */
export interface FlowNode {
  id: string;
  type: NodeType;
  x: number;
  y: number;
  config: Record<string, unknown>;
}

export interface FlowEdge {
  from: string;
  fromPort: string;
  to: string;
}

export type FlowTrigger = { type: 'keywords'; keywords: string[] } | { type: 'newContact' };
export type FlowStatus = 'draft' | 'active' | 'archived';

export interface FlowGraph {
  id: string;
  name: string;
  status: FlowStatus;
  /** Null until the team sets one. */
  trigger: FlowTrigger | null;
  nodes: FlowNode[];
  edges: FlowEdge[];
  /** The lower number is tried first when several flows match a message. */
  priority: number;
}

export class FlowShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlowShapeError';
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const NODE_ID = /^[A-Za-z0-9_-]{1,40}$/;
export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,29}$/;

/* ───────────────────────── ports ───────────────────────── */

export interface Port {
  id: string;
  label: string;
  /** Whether this is the normal path (green) or the failure path (red). */
  tone: 'ok' | 'bad';
  /** A port that must lead somewhere before the flow can go live (a button, true or false). */
  branch: boolean;
}

const buttonPorts = (buttons: readonly unknown[]): Port[] =>
  buttons.map((title, index) => ({ id: `btn${index}`, label: typeof title === 'string' && title.trim() ? title.trim() : `Button ${index + 1}`, tone: 'ok', branch: true }));

/** The outputs a step has. Buttons make one port each; jump and end have none. */
export function portsOf(node: Pick<FlowNode, 'type' | 'config'>): Port[] {
  const config = node.config;
  switch (node.type) {
    case 'sendButtons':
      return buttonPorts(Array.isArray(config['buttons']) ? config['buttons'] : []);
    case 'askButtonOption':
      return [...buttonPorts(Array.isArray(config['buttons']) ? config['buttons'] : []), { id: 'invalid', label: 'invalid', tone: 'bad', branch: false }];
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

/** Steps that stop and wait for the person (or the clock) before going on. */
export const isWaiting = (type: NodeType): boolean => type === 'sendButtons' || type === 'askButtonOption' || type === 'delay' || isAskType(type);

/* ───────────────────────── reading ───────────────────────── */

const str = (value: unknown, where: string, max: number): string => {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new FlowShapeError(`${where} must be text`);
  if (value.length > max) throw new FlowShapeError(`${where} can be at most ${max} characters`);
  return value;
};

const buttonList = (value: unknown, where: string): string[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new FlowShapeError(`${where} must be a list`);
  if (value.length > 3) throw new FlowShapeError(`${where}: at most three buttons`);
  return value.map((b, i) => str(b, `${where} button ${i + 1}`, MAX_BUTTON_LENGTH).trim());
};

/** Reads one step's settings: the right fields for its type, each the right kind and size; missing fields become empty. */
export function readConfig(type: NodeType, raw: unknown, where: string): Record<string, unknown> {
  const c = raw === undefined || raw === null ? {} : raw;
  if (!isRecord(c)) throw new FlowShapeError(`${where}: the settings must be an object`);
  switch (type) {
    case 'start':
    case 'end':
      return {};
    case 'sendText':
      return { text: str(c['text'], `${where}: the message`, MAX_FLOW_TEXT) };
    case 'sendButtons':
      return { text: str(c['text'], `${where}: the message`, MAX_FLOW_TEXT), buttons: buttonList(c['buttons'], where) };
    case 'sendTemplate': {
      const params = c['params'] === undefined || c['params'] === null ? [] : c['params'];
      if (!Array.isArray(params) || params.length > 10) throw new FlowShapeError(`${where}: the template values must be a list of at most 10`);
      return { templateId: str(c['templateId'], `${where}: the template`, 80), params: params.map((p, i) => str(p, `${where}: template value ${i + 1}`, 200)) };
    }
    case 'askText':
    case 'askNumber':
    case 'askEmail':
    case 'askPhone':
      return { question: str(c['question'], `${where}: the question`, MAX_FLOW_TEXT), variable: str(c['variable'], `${where}: the variable`, 30).trim(), retryText: str(c['retryText'], `${where}: the retry text`, MAX_FLOW_TEXT) };
    case 'askButtonOption':
      return { question: str(c['question'], `${where}: the question`, MAX_FLOW_TEXT), buttons: buttonList(c['buttons'], where), variable: str(c['variable'], `${where}: the variable`, 30).trim() };
    case 'condition': {
      const op = c['op'] === undefined || c['op'] === null ? 'equals' : c['op'];
      if (typeof op !== 'string' || !(CONDITION_OPS as readonly string[]).includes(op)) throw new FlowShapeError(`${where}: the comparison is not known`);
      return { variable: str(c['variable'], `${where}: the variable`, 30).trim(), op, value: str(c['value'], `${where}: the value`, 200) };
    }
    case 'setVariable':
      return { name: str(c['name'], `${where}: the variable`, 30).trim(), value: str(c['value'], `${where}: the value`, 500) };
    case 'delay': {
      const minutes = c['minutes'] === undefined || c['minutes'] === null ? 0 : c['minutes'];
      if (typeof minutes !== 'number' || !Number.isFinite(minutes)) throw new FlowShapeError(`${where}: the wait must be a number of minutes`);
      return { minutes: Math.round(minutes) };
    }
    case 'updateContact':
      return { addToGroup: str(c['addToGroup'], `${where}: the group`, 40).trim(), name: str(c['name'], `${where}: the name`, 80).trim() };
    case 'assignToAgent':
      return { assignee: str(c['assignee'], `${where}: the person`, 40).trim() };
    case 'httpRequest': {
      const method = c['method'] === undefined || c['method'] === null ? 'GET' : c['method'];
      if (typeof method !== 'string' || !(HTTP_METHODS as readonly string[]).includes(method)) throw new FlowShapeError(`${where}: the method is not known`);
      return {
        method,
        url: str(c['url'], `${where}: the web address`, 2000).trim(),
        connectionId: str(c['connectionId'], `${where}: the saved header`, 80).trim(),
        body: str(c['body'], `${where}: the body`, MAX_HTTP_BODY),
        saveAs: pairList(c['saveAs'], MAX_SAVE_ANSWERS, `${where}: the saved answers`, 'path', 100),
      };
    }
    case 'sheetsAddRow': {
      const values = c['values'] === undefined || c['values'] === null ? [] : c['values'];
      if (!Array.isArray(values) || values.length > MAX_SHEET_VALUES) throw new FlowShapeError(`${where}: the cell values must be a list of at most ${MAX_SHEET_VALUES}`);
      return { ...sheetBase(c, where), values: values.map((v, i) => str(v, `${where}: cell value ${i + 1}`, 500)) };
    }
    case 'sheetsLookup':
      return { ...sheetBase(c, where), column: str(c['column'], `${where}: the column`, 3).trim().toUpperCase(), value: str(c['value'], `${where}: the value`, 500), returns: pairList(c['returns'], MAX_SHEET_RETURNS, `${where}: the values to keep`, 'column', 3) };
    case 'jumpTo':
      return { nodeId: str(c['nodeId'], `${where}: the step`, 40).trim() };
  }
}

const sheetBase = (c: Record<string, unknown>, where: string): { connectionId: string; spreadsheetId: string; sheet: string } => ({
  connectionId: str(c['connectionId'], `${where}: the Google account`, 80).trim(),
  spreadsheetId: str(c['spreadsheetId'], `${where}: the sheet`, 120).trim(),
  sheet: str(c['sheet'], `${where}: the tab`, 100).trim(),
});

/** A list of {variable, <second>} pairs, each part text of a size. */
function pairList<K extends 'path' | 'column'>(value: unknown, max: number, where: string, second: K, secondMax: number): Array<{ variable: string } & Record<K, string>> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) throw new FlowShapeError(`${where} must be a list of at most ${max}`);
  return value.map((entry, i) => {
    if (!isRecord(entry)) throw new FlowShapeError(`${where}: entry ${i + 1} must be an object`);
    const variable = str(entry['variable'], `${where}: variable ${i + 1}`, 30).trim();
    const other = str(entry[second], `${where}: ${second} ${i + 1}`, secondMax).trim();
    return { variable, [second]: second === 'column' ? other.toUpperCase() : other } as { variable: string } & Record<K, string>;
  });
}

const coordinate = (value: unknown, where: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new FlowShapeError(`${where} must be a number`);
  return Math.max(-20_000, Math.min(20_000, Math.round(value)));
};

export function readTrigger(raw: unknown, where: string): FlowTrigger | null {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) throw new FlowShapeError(`${where}: the trigger must be an object`);
  if (raw['type'] === 'newContact') return { type: 'newContact' };
  if (raw['type'] !== 'keywords') throw new FlowShapeError(`${where}: the trigger type is not known`);
  const list = raw['keywords'];
  if (!Array.isArray(list)) throw new FlowShapeError(`${where}: the keywords must be a list`);
  if (list.length > MAX_FLOW_KEYWORDS) throw new FlowShapeError(`${where}: at most ${MAX_FLOW_KEYWORDS} keywords`);
  const keywords = [...new Set(list.map((k) => str(k, `${where}: a keyword`, MAX_KEYWORD_LENGTH).trim().toLowerCase()).filter(Boolean))];
  return { type: 'keywords', keywords };
}

/** The ports a step may have an edge from, as ids. */
const portIds = (node: FlowNode): string[] => portsOf(node).map((p) => p.id);

/**
 * Reads one flow. Throws FlowShapeError with a plain sentence for an unknown step type, a repeated or missing id, an edge to or from a
 * step that is not there, an edge from a port the step does not have, or two edges from one port. Incomplete settings are fine.
 */
export function parseFlowGraph(raw: unknown, index = 0): FlowGraph {
  const where = `flow ${index + 1}`;
  if (!isRecord(raw)) throw new FlowShapeError(`${where} must be an object`);
  const id = typeof raw['id'] === 'string' && raw['id'].trim() ? raw['id'].trim() : null;
  if (!id || id.length > 80) throw new FlowShapeError(`${where} has no id`);
  const name = typeof raw['name'] === 'string' ? raw['name'].trim().slice(0, MAX_FLOW_NAME) : '';
  if (!name) throw new FlowShapeError(`${where} has no name`);
  const status: FlowStatus = raw['status'] === 'active' || raw['status'] === 'archived' ? raw['status'] : 'draft';
  const rawNodes = raw['nodes'] === undefined ? [] : raw['nodes'];
  const rawEdges = raw['edges'] === undefined ? [] : raw['edges'];
  if (!Array.isArray(rawNodes) || !Array.isArray(rawEdges)) throw new FlowShapeError(`${where}: nodes and edges must be lists`);
  if (rawNodes.length > MAX_FLOW_NODES) throw new FlowShapeError(`${where} can have at most ${MAX_FLOW_NODES} steps`);
  if (rawEdges.length > MAX_FLOW_EDGES) throw new FlowShapeError(`${where} can have at most ${MAX_FLOW_EDGES} connections`);
  const seen = new Set<string>();
  const nodes = rawNodes.map((entry, i): FlowNode => {
    const at = `${where} step ${i + 1}`;
    if (!isRecord(entry)) throw new FlowShapeError(`${at} must be an object`);
    const nodeId = entry['id'];
    if (typeof nodeId !== 'string' || !NODE_ID.test(nodeId)) throw new FlowShapeError(`${at} has no valid id`);
    if (seen.has(nodeId)) throw new FlowShapeError(`${at}: the id "${nodeId}" is used twice`);
    seen.add(nodeId);
    const type = (NODE_TYPES as readonly unknown[]).find((t) => t === entry['type']) as NodeType | undefined;
    if (!type) throw new FlowShapeError(`${at}: the step type "${String(entry['type']).slice(0, 40)}" is not known`);
    return { id: nodeId, type, x: coordinate(entry['x'], `${at}: x`), y: coordinate(entry['y'], `${at}: y`), config: readConfig(type, entry['config'], at) };
  });
  if (nodes.filter((n) => n.type === 'start').length > 1) throw new FlowShapeError(`${where} has more than one Start step`);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const used = new Set<string>();
  const edges = rawEdges.map((entry, i): FlowEdge => {
    const at = `${where} connection ${i + 1}`;
    if (!isRecord(entry) || typeof entry['from'] !== 'string' || typeof entry['fromPort'] !== 'string' || typeof entry['to'] !== 'string') throw new FlowShapeError(`${at} must have from, fromPort and to`);
    const source = byId.get(entry['from']);
    const target = byId.get(entry['to']);
    if (!source || !target) throw new FlowShapeError(`${at} joins a step that is not there`);
    if (target.type === 'start') throw new FlowShapeError(`${at} goes into the Start step`);
    if (!portIds(source).includes(entry['fromPort'])) throw new FlowShapeError(`${at} leaves a port that "${source.id}" does not have`);
    const key = `${source.id}\u0000${entry['fromPort']}`;
    if (used.has(key)) throw new FlowShapeError(`${at}: a port can have only one connection`);
    used.add(key);
    return { from: source.id, fromPort: entry['fromPort'], to: target.id };
  });
  const priority = typeof raw['priority'] === 'number' && Number.isFinite(raw['priority']) ? raw['priority'] : 0;
  return { id, name, status, trigger: readTrigger(raw['trigger'], where), nodes, edges, priority };
}

/** Reads the stored list. A flow that cannot be read is left out and reported, so one bad flow never takes the whole customer book down. */
export function parseFlowGraphs(raw: unknown, onBad: (message: string) => void = (m) => console.error(`whatsapp-crm.json: ${m}`)): FlowGraph[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('whatsapp-crm.json: "flowGraphs" must be an array');
  const flows: FlowGraph[] = [];
  raw.slice(0, MAX_FLOW_GRAPHS).forEach((entry, index) => {
    try {
      const flow = parseFlowGraph(entry, index);
      if (flows.some((f) => f.id === flow.id)) throw new FlowShapeError(`flow ${index + 1}: the id is used twice`);
      flows.push(flow);
    } catch (error) {
      if (!(error instanceof FlowShapeError)) throw error;
      onBad(`flowGraphs: ${error.message} (this flow is ignored)`);
    }
  });
  return flows;
}

/* ───────────────────────── helpers ───────────────────────── */

export const nodeById = (flow: FlowGraph, id: string): FlowNode | undefined => flow.nodes.find((n) => n.id === id);
export const edgeFrom = (flow: FlowGraph, from: string, port: string): FlowEdge | undefined => flow.edges.find((e) => e.from === from && e.fromPort === port);
export const startNode = (flow: FlowGraph): FlowNode | undefined => flow.nodes.find((n) => n.type === 'start');

const cfgText = (node: FlowNode, key: string): string => (typeof node.config[key] === 'string' ? (node.config[key] as string) : '');
export const cfgString = cfgText;
export const cfgButtons = (node: FlowNode): string[] => (Array.isArray(node.config['buttons']) ? (node.config['buttons'] as unknown[]).filter((b): b is string => typeof b === 'string') : []);
export const cfgParams = (node: FlowNode): string[] => (Array.isArray(node.config['params']) ? (node.config['params'] as unknown[]).filter((b): b is string => typeof b === 'string') : []);
export const cfgList = (node: FlowNode, key: string): string[] => (Array.isArray(node.config[key]) ? (node.config[key] as unknown[]).filter((b): b is string => typeof b === 'string') : []);
