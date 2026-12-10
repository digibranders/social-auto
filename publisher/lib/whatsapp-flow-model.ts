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
import { readStepExtras } from './whatsapp-sequences.js';
import { CHANGE_KINDS, readConditions, type ChangeKind, type ContactCondition } from './whatsapp-flow-conditions.js';
import { DATE_FORMATS, DEFAULT_TIMEZONE, MAX_ASK_KEYWORDS, MAX_LIST_BUTTON, MAX_LIST_ROWS, MAX_ROW_DESCRIPTION, MAX_ROW_TITLE, MAX_SWITCH_CASES, MEDIA_KINDS, type DateFormat, type ListRow, type MediaKind } from './whatsapp-flow-blocks.js';

export const MAX_FLOW_GRAPHS = 30;
export const MAX_FLOW_NODES = 60;
export const MAX_FLOW_EDGES = 200;
export const MAX_FLOW_TEXT = 1024;
export const MAX_FLOW_KEYWORDS = 20;
export const MAX_AD_IDS = 20;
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
  'sendList',
  'sendMedia',
  'sendLocation',
  'askText',
  'askNumber',
  'askEmail',
  'askPhone',
  'askButtonOption',
  'askListOption',
  'askDate',
  'askKeyword',
  'askUrl',
  'askFile',
  'askLocation',
  'condition',
  'switch',
  'businessHours',
  'dateTime',
  'setVariable',
  'delay',
  'updateContact',
  'assignToAgent',
  'httpRequest',
  'sheetsAddRow',
  'sheetsLookup',
  'jumpTo',
  'goToFlow',
  'waitForStatus',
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
  sendList: 'Send List',
  sendMedia: 'Send Media',
  sendLocation: 'Send Location',
  askListOption: 'Ask List Option',
  askDate: 'Ask Date',
  askKeyword: 'Ask Keyword',
  askUrl: 'Ask URL',
  askFile: 'Ask File',
  askLocation: 'Ask Location',
  switch: 'Switch',
  businessHours: 'Business Hours',
  dateTime: 'Date and Time',
  goToFlow: 'Go to Flow',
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
  waitForStatus: 'Wait for Status',
  end: 'End',
};

export const MAX_LABEL = 40;
export const MAX_HEADER = 60;
export const MAX_FOOTER = 60;
export const MAX_ATTEMPTS = 5;
export const DEFAULT_ATTEMPTS = 3;
export const MAX_BRANCHES = 15;
export const MAX_BRANCH_TEMPLATES = 5;
export const MAX_POOL = 20;
export const MAX_TAG_CHANGES = 10;
export const MAX_DETAIL_CHANGES = 10;
export const MAX_PATTERN = 100;
export const ASSIGN_MODES = ['person', 'roundRobin', 'inbox'] as const;
export const WAIT_STATUSES = ['delivered', 'read'] as const;
export const DETAIL_FIELDS = ['firstName', 'lastName', 'email', 'company', 'industry', 'website', 'address'] as const;
/** The steps that send something and so can be told to carry on when it fails. */
export const CAN_CONTINUE: ReadonlySet<NodeType> = new Set<NodeType>(['sendText', 'sendTemplate', 'sendMedia', 'sendLocation', 'sendButtons', 'sendList']);

/** One quick-reply button of one template that starts a flow on its own branch. */
export interface Branch {
  templateId: string;
  button: string;
}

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

export type AskKind = 'askText' | 'askNumber' | 'askEmail' | 'askPhone' | 'askDate' | 'askKeyword' | 'askUrl' | 'askFile' | 'askLocation';
export const ASK_TYPES: readonly AskKind[] = ['askText', 'askNumber', 'askEmail', 'askPhone', 'askDate', 'askKeyword', 'askUrl', 'askFile', 'askLocation'];
export const isAskType = (type: NodeType): type is AskKind => (ASK_TYPES as readonly string[]).includes(type);

export type FlowNodeConfig =
  | { type: 'waitForStatus'; status: (typeof WAIT_STATUSES)[number]; minutes: number }
  | { type: 'start' }
  | { type: 'sendText'; text: string }
  | { type: 'sendButtons'; text: string; buttons: string[] }
  | { type: 'sendTemplate'; templateId: string; params: string[]; media?: { fileId: string }[]; offerHours?: number }
  | { type: Exclude<AskKind, 'askKeyword'>; question: string; variable: string; retryText: string }
  | { type: 'askKeyword'; question: string; variable: string; retryText: string; keywords: string[] }
  | { type: 'sendList'; text: string; button: string; rows: ListRow[] }
  | { type: 'askListOption'; question: string; button: string; rows: ListRow[]; variable: string }
  | { type: 'sendMedia'; mediaKind: MediaKind; url: string; caption: string; filename: string }
  | { type: 'sendLocation'; latitude: string; longitude: string; name: string; address: string }
  | { type: 'switch'; variable: string; cases: string[] }
  | { type: 'businessHours'; timezone: string; days: number[]; from: string; to: string }
  | { type: 'dateTime'; variable: string; timezone: string; format: DateFormat }
  | { type: 'goToFlow'; flowId: string }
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
  /** The name the team gave this step; missing means its type's name. */
  label?: string;
}

export interface FlowEdge {
  from: string;
  fromPort: string;
  to: string;
}

/** How a keyword is looked for: as a whole word anywhere (contains, the default), as the whole message, or at its start. */
export const KEYWORD_MATCHES = ['contains', 'exact', 'startsWith'] as const;
export type KeywordMatch = (typeof KEYWORD_MATCHES)[number];

/** How one keyword is compared, when it differs from "anywhere in the message, capitals ignored". */
export interface KeywordOption {
  match?: Exclude<KeywordMatch, 'contains'>;
  caseSensitive?: true;
}

export type FlowTrigger =
  /**
   * `options` holds each keyword's own settings, by keyword. Flows saved before it existed have `match` and `caseSensitive` for all their
   * keywords instead; a flow has one form or the other.
   */
  | { type: 'keywords'; keywords: string[]; match?: Exclude<KeywordMatch, 'contains'>; caseSensitive?: true; regex?: true; options?: Record<string, KeywordOption> }
  /** A person arrives from a Click-to-WhatsApp ad: any ad, or (when `adIds` is there) only the listed ones. */
  | { type: 'ad'; adIds?: string[] }
  | { type: 'newContact' }
  | { type: 'anyMessage' }
  /** The branches are kept on the Start step, which has one output for each. */
  | { type: 'templateButton' }
  | { type: 'contact'; on: ChangeKind; conditions: ContactCondition[] }
  | { type: 'webhook' }
  /** When no other flow and no keyword reply matches. */
  | { type: 'fallback' };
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
  /** When the flow was made (ISO); flows made before this was kept have none. */
  createdAt?: string;
  /** When it last went live, so a "contact changed" rule starts over each time. */
  publishedAt?: string;
  /** SHA-256 of the token of its web address; the token itself is shown once and not kept. */
  hookHash?: string;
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

const rowPorts = (rows: unknown): Port[] =>
  (Array.isArray(rows) ? rows : []).map((row, index) => {
    const title = isRecord(row) && typeof row['title'] === 'string' ? row['title'].trim() : '';
    return { id: `row${index}`, label: title || `Choice ${index + 1}`, tone: 'ok', branch: true };
  });

const INVALID: Port = { id: 'invalid', label: 'invalid', tone: 'bad', branch: false };

/** The outputs a step has. Buttons, list rows and switch cases make one port each; jump, go to flow and end have none. */
export const branchesOf = (config: Record<string, unknown>): Branch[] =>
  (Array.isArray(config['branches']) ? (config['branches'] as unknown[]) : []).flatMap((b): Branch[] => (isRecord(b) && typeof b['templateId'] === 'string' && typeof b['button'] === 'string' ? [{ templateId: b['templateId'], button: b['button'] }] : []));

const FAILED: Port = { id: 'failed', label: 'failed', tone: 'bad', branch: false };

export function portsOf(node: Pick<FlowNode, 'type' | 'config'>): Port[] {
  const ports = outputsOf(node);
  return CAN_CONTINUE.has(node.type) && node.config['continueOnFail'] === true ? [...ports, FAILED] : ports;
}

function outputsOf(node: Pick<FlowNode, 'type' | 'config'>): Port[] {
  const config = node.config;
  switch (node.type) {
    case 'start': {
      const branches = branchesOf(config);
      if (branches.length) return branches.map((b, i): Port => ({ id: `btn${i}`, label: b.button || `Button ${i + 1}`, tone: 'ok', branch: false }));
      return [{ id: 'next', label: 'next', tone: 'ok', branch: false }];
    }
    case 'waitForStatus':
      return [
        { id: 'reached', label: config['status'] === 'read' ? 'read' : 'delivered', tone: 'ok', branch: false },
        { id: 'timeout', label: 'timeout', tone: 'bad', branch: false },
      ];
    case 'sendButtons':
      return buttonPorts(Array.isArray(config['buttons']) ? config['buttons'] : []);
    case 'askButtonOption':
      return [...buttonPorts(Array.isArray(config['buttons']) ? config['buttons'] : []), { id: 'other', label: 'any other answer', tone: 'ok', branch: false }, INVALID];
    case 'askText':
    case 'askNumber':
    case 'askEmail':
    case 'askPhone':
    case 'askDate':
    case 'askKeyword':
    case 'askUrl':
    case 'askFile':
    case 'askLocation':
      return [{ id: 'success', label: 'success', tone: 'ok', branch: false }, INVALID];
    case 'sendList':
      return rowPorts(config['rows']);
    case 'askListOption':
      return [...rowPorts(config['rows']), INVALID];
    case 'switch':
      return [
        ...(Array.isArray(config['cases']) ? config['cases'] : []).map((value, index): Port => ({ id: `case${index}`, label: typeof value === 'string' && value.trim() ? value.trim() : `Case ${index + 1}`, tone: 'ok', branch: true })),
        { id: 'default', label: 'default', tone: 'bad', branch: false },
      ];
    case 'businessHours':
      return [
        { id: 'open', label: 'open', tone: 'ok', branch: true },
        { id: 'closed', label: 'closed', tone: 'bad', branch: true },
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
    case 'goToFlow':
    case 'end':
      return [];
    default:
      return [{ id: 'next', label: 'next', tone: 'ok', branch: false }];
  }
}

/** Steps that stop and wait for the person (or the clock) before going on. */
export const isWaiting = (type: NodeType): boolean => type === 'waitForStatus' || type === 'sendButtons' || type === 'sendList' || type === 'askButtonOption' || type === 'askListOption' || type === 'delay' || isAskType(type);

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

const textList = (value: unknown, where: string, max: number, length: number): string[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) throw new FlowShapeError(`${where} must be a list of at most ${max}`);
  return value.map((entry, i) => str(entry, `${where} ${i + 1}`, length).trim());
};

const rowList = (value: unknown, where: string): ListRow[] => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_LIST_ROWS) throw new FlowShapeError(`${where}: the choices must be a list of at most ${MAX_LIST_ROWS}`);
  return value.map((entry, i) => {
    if (!isRecord(entry)) throw new FlowShapeError(`${where}: choice ${i + 1} must be an object`);
    return { title: str(entry['title'], `${where}: choice ${i + 1}`, MAX_ROW_TITLE).trim(), description: str(entry['description'], `${where}: the description of choice ${i + 1}`, MAX_ROW_DESCRIPTION).trim() };
  });
};

const oneOf = <T extends string>(value: unknown, list: readonly T[], fallback: T, where: string): T => {
  if (value === undefined || value === null || value === '') return fallback;
  const found = list.find((entry) => entry === value);
  if (!found) throw new FlowShapeError(`${where} is not known`);
  return found;
};

/** Reads one step's settings: the right fields for its type, each the right kind and size; missing fields become empty. */
export function readConfig(type: NodeType, raw: unknown, where: string): Record<string, unknown> {
  const read = readOwnConfig(type, raw, where);
  return CAN_CONTINUE.has(type) && isRecord(raw) && raw['continueOnFail'] === true ? { ...read, continueOnFail: true } : read;
}

/** A number of tries from 1 to 5; left out when it is the usual one. */
const attempts = (value: unknown, where: string): { maxAttempts?: number } => {
  if (value === undefined || value === null || value === DEFAULT_ATTEMPTS) return {};
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_ATTEMPTS) throw new FlowShapeError(`${where}: the number of tries is from 1 to ${MAX_ATTEMPTS}`);
  return { maxAttempts: value as number };
};

/** The optional heading and footer of a message with buttons; left out when empty. */
const framing = (c: Record<string, unknown>, where: string): { header?: string; footer?: string } => {
  const header = str(c['header'], `${where}: the heading`, MAX_HEADER);
  const footer = str(c['footer'], `${where}: the footer`, MAX_FOOTER);
  return { ...(header ? { header } : {}), ...(footer ? { footer } : {}) };
};

function readOwnConfig(type: NodeType, raw: unknown, where: string): Record<string, unknown> {
  const c = raw === undefined || raw === null ? {} : raw;
  if (!isRecord(c)) throw new FlowShapeError(`${where}: the settings must be an object`);
  switch (type) {
    case 'start': {
      const branches = c['branches'] === undefined || c['branches'] === null ? [] : c['branches'];
      if (!Array.isArray(branches) || branches.length > MAX_BRANCHES) throw new FlowShapeError(`${where}: at most ${MAX_BRANCHES} template buttons`);
      const read = branches.map((b, i): Branch => {
        const e = isRecord(b) ? b : {};
        return { templateId: str(e['templateId'], `${where}: template ${i + 1}`, 80), button: str(e['button'], `${where}: button ${i + 1}`, 40).trim() };
      });
      if (new Set(read.map((b) => b.templateId)).size > MAX_BRANCH_TEMPLATES) throw new FlowShapeError(`${where}: at most ${MAX_BRANCH_TEMPLATES} templates`);
      return read.length ? { branches: read } : {};
    }
    case 'end':
      return {};
    case 'waitForStatus': {
      const minutes = c['minutes'] === undefined || c['minutes'] === null ? MAX_DELAY_MINUTES : c['minutes'];
      if (typeof minutes !== 'number' || !Number.isFinite(minutes)) throw new FlowShapeError(`${where}: the wait must be a number of minutes`);
      return { status: oneOf(c['status'], WAIT_STATUSES, 'delivered', `${where}: the status`), minutes: Math.round(minutes) };
    }
    case 'sendText':
      return { text: str(c['text'], `${where}: the message`, MAX_FLOW_TEXT), ...(c['previewUrl'] === true ? { previewUrl: true } : {}) };
    case 'sendButtons':
      return { text: str(c['text'], `${where}: the message`, MAX_FLOW_TEXT), buttons: buttonList(c['buttons'], where), ...framing(c, where) };
    case 'sendTemplate': {
      const params = c['params'] === undefined || c['params'] === null ? [] : c['params'];
      if (!Array.isArray(params) || params.length > 10) throw new FlowShapeError(`${where}: the template values must be a list of at most 10`);
      const backups = c['backups'] === undefined || c['backups'] === null ? [] : c['backups'];
      if (!Array.isArray(backups) || backups.length > 10) throw new FlowShapeError(`${where}: the backup texts must be a list of at most 10`);
      const kept = backups.map((p, i) => str(p, `${where}: backup text ${i + 1}`, 100));
      return { templateId: str(c['templateId'], `${where}: the template`, 80), params: params.map((p, i) => str(p, `${where}: template value ${i + 1}`, 200)), ...(kept.some(Boolean) ? { backups: kept } : {}), ...readStepExtras(c) };
    }
    case 'askText':
    case 'askNumber':
    case 'askEmail':
    case 'askPhone':
    case 'askDate':
    case 'askUrl':
    case 'askFile':
    case 'askLocation':
      return askBase(c, where);
    case 'askKeyword':
      return { ...askBase(c, where), keywords: textList(c['keywords'], `${where}: the words`, MAX_ASK_KEYWORDS, MAX_KEYWORD_LENGTH) };
    case 'sendList':
      return { text: str(c['text'], `${where}: the message`, MAX_FLOW_TEXT), button: str(c['button'], `${where}: the button`, MAX_LIST_BUTTON).trim(), rows: rowList(c['rows'], where) };
    case 'askListOption':
      return { question: str(c['question'], `${where}: the question`, MAX_FLOW_TEXT), button: str(c['button'], `${where}: the button`, MAX_LIST_BUTTON).trim(), rows: rowList(c['rows'], where), variable: str(c['variable'], `${where}: the variable`, 30).trim() };
    case 'sendMedia':
      return {
        mediaKind: oneOf(c['mediaKind'], MEDIA_KINDS, 'image', `${where}: the kind of file`),
        url: str(c['url'], `${where}: the file address`, 2000).trim(),
        caption: str(c['caption'], `${where}: the caption`, MAX_FLOW_TEXT),
        filename: str(c['filename'], `${where}: the file name`, 200).trim(),
      };
    case 'sendLocation':
      return { latitude: str(c['latitude'], `${where}: the latitude`, 20).trim(), longitude: str(c['longitude'], `${where}: the longitude`, 20).trim(), name: str(c['name'], `${where}: the place`, 100).trim(), address: str(c['address'], `${where}: the address`, 200).trim() };
    case 'switch':
      return { variable: str(c['variable'], `${where}: the variable`, 30).trim(), cases: textList(c['cases'], `${where}: the cases`, MAX_SWITCH_CASES, 40) };
    case 'businessHours': {
      const days = c['days'] === undefined || c['days'] === null ? [] : c['days'];
      if (!Array.isArray(days) || days.length > 7 || !days.every((d) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)) throw new FlowShapeError(`${where}: the days must be a list of 0 (Sunday) to 6`);
      return { timezone: str(c['timezone'], `${where}: the time zone`, 60).trim() || DEFAULT_TIMEZONE, days: [...new Set(days as number[])].sort((a, b) => a - b), from: str(c['from'], `${where}: the opening time`, 5).trim(), to: str(c['to'], `${where}: the closing time`, 5).trim() };
    }
    case 'dateTime':
      return { variable: str(c['variable'], `${where}: the variable`, 30).trim(), timezone: str(c['timezone'], `${where}: the time zone`, 60).trim() || DEFAULT_TIMEZONE, format: oneOf(c['format'], DATE_FORMATS, 'date', `${where}: the format`) };
    case 'goToFlow':
      return { flowId: str(c['flowId'], `${where}: the flow`, 80).trim() };
    case 'askButtonOption':
      {
        const retryText = str(c['retryText'], `${where}: the retry text`, MAX_FLOW_TEXT);
        return { question: str(c['question'], `${where}: the question`, MAX_FLOW_TEXT), buttons: buttonList(c['buttons'], where), variable: str(c['variable'], `${where}: the variable`, 30).trim(), ...(retryText ? { retryText } : {}), ...framing(c, where), ...attempts(c['maxAttempts'], where) };
      }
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
    {
      const removeFromGroup = str(c['removeFromGroup'], `${where}: the group`, 40).trim();
      const tags = textList(c['tags'], `${where}: the tags`, MAX_TAG_CHANGES, 40).filter(Boolean);
      const details = c['details'] === undefined || c['details'] === null ? [] : c['details'];
      if (!Array.isArray(details) || details.length > MAX_DETAIL_CHANGES) throw new FlowShapeError(`${where}: at most ${MAX_DETAIL_CHANGES} details`);
      const kept = details.map((d, i) => {
        const e = isRecord(d) ? d : {};
        return { field: str(e['field'], `${where}: detail ${i + 1}`, 70).trim(), value: str(e['value'], `${where}: the value of detail ${i + 1}`, 500) };
      });
      return { addToGroup: str(c['addToGroup'], `${where}: the group`, 40).trim(), name: str(c['name'], `${where}: the name`, 80).trim(), ...(removeFromGroup ? { removeFromGroup } : {}), ...(tags.length ? { tags } : {}), ...(kept.length ? { details: kept } : {}) };
    }
    case 'assignToAgent': {
      const mode = oneOf(c['mode'], ASSIGN_MODES, 'person', `${where}: how to assign`);
      const pool = textList(c['pool'], `${where}: the people`, MAX_POOL, 64).filter(Boolean);
      const message = str(c['message'], `${where}: the message`, MAX_FLOW_TEXT);
      return { assignee: str(c['assignee'], `${where}: the person`, 64).trim(), ...(mode === 'person' ? {} : { mode }), ...(pool.length ? { pool } : {}), ...(message ? { message } : {}) };
    }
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

const askBase = (c: Record<string, unknown>, where: string): { question: string; variable: string; retryText: string; maxAttempts?: number } => ({
  ...attempts(c['maxAttempts'], where),
  question: str(c['question'], `${where}: the question`, MAX_FLOW_TEXT),
  variable: str(c['variable'], `${where}: the variable`, 30).trim(),
  retryText: str(c['retryText'], `${where}: the retry text`, MAX_FLOW_TEXT),
});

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
  const type = raw['type'];
  if (type === 'newContact' || type === 'anyMessage' || type === 'templateButton' || type === 'webhook' || type === 'fallback') return { type };
  if (type === 'ad') return raw['adIds'] === undefined || raw['adIds'] === null ? { type } : { type, adIds: readAdIds(raw['adIds'], where) };
  if (type === 'contact') {
    const on = oneOf(raw['on'], CHANGE_KINDS, 'both', `${where}: when to start`);
    try {
      return { type: 'contact', on, conditions: readConditions(raw['conditions']) };
    } catch (error) {
      throw new FlowShapeError(`${where}: ${error instanceof Error ? error.message : 'a condition is not valid'}`);
    }
  }
  if (type !== 'keywords') throw new FlowShapeError(`${where}: the trigger type is not known`);
  const list = raw['keywords'];
  if (!Array.isArray(list)) throw new FlowShapeError(`${where}: the keywords must be a list`);
  if (list.length > MAX_FLOW_KEYWORDS) throw new FlowShapeError(`${where}: at most ${MAX_FLOW_KEYWORDS} keywords`);
  const regex = raw['regex'] === true;
  const caseSensitive = raw['caseSensitive'] === true;
  const length = regex ? MAX_PATTERN : MAX_KEYWORD_LENGTH;
  if (!regex && isRecord(raw['options'])) return readKeywordOptions(raw, list, raw['options'], where);
  const keywords = [...new Set(list.map((k) => str(k, `${where}: a keyword`, length).trim()).map((k) => (caseSensitive || regex ? k : k.toLowerCase())).filter(Boolean))];
  const match = oneOf(raw['match'], KEYWORD_MATCHES, 'contains', `${where}: the way to match`);
  return { type: 'keywords', keywords, ...(match === 'contains' ? {} : { match }), ...(caseSensitive ? { caseSensitive: true as const } : {}), ...(regex ? { regex: true as const } : {}) };
}

function readAdIds(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) throw new FlowShapeError(`${where}: the ad IDs must be a list`);
  const ids = [...new Set(value.map((id) => str(id, `${where}: an ad ID`, 30).trim()).filter(Boolean))];
  if (ids.length > MAX_AD_IDS) throw new FlowShapeError(`${where}: at most ${MAX_AD_IDS} ad IDs`);
  if (!ids.every((id) => /^\d+$/.test(id))) throw new FlowShapeError(`${where}: an ad ID is digits only`);
  return ids;
}

/** Keywords that each have their own settings. A shared setting still in the input applies to the keywords with none of their own. */
function readKeywordOptions(raw: Record<string, unknown>, list: unknown[], options: Record<string, unknown>, where: string): FlowTrigger {
  const shared = { match: raw['match'], caseSensitive: raw['caseSensitive'] };
  const kept = new Map<string, KeywordOption>();
  for (const entry of list) {
    const typed = str(entry, `${where}: a keyword`, MAX_KEYWORD_LENGTH).trim();
    const own = Object.hasOwn(options, typed) ? options[typed] : shared;
    const setting = isRecord(own) ? own : {};
    const match = oneOf(setting['match'], KEYWORD_MATCHES, 'contains', `${where}: the way to match`);
    const caseSensitive = setting['caseSensitive'] === true;
    const keyword = caseSensitive ? typed : typed.toLowerCase();
    if (keyword && !kept.has(keyword)) kept.set(keyword, { ...(match === 'contains' ? {} : { match }), ...(caseSensitive ? { caseSensitive: true as const } : {}) });
  }
  const special = [...kept].filter(([, option]) => Object.keys(option).length > 0);
  return { type: 'keywords', keywords: [...kept.keys()], ...(special.length ? { options: Object.fromEntries(special) } : {}) };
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
    const label = str(entry['label'], `${at}: the name`, MAX_LABEL).trim();
    return { id: nodeId, type, x: coordinate(entry['x'], `${at}: x`), y: coordinate(entry['y'], `${at}: y`), config: readConfig(type, entry['config'], at), ...(label ? { label } : {}) };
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
  const createdAt = typeof raw['createdAt'] === 'string' && !Number.isNaN(Date.parse(raw['createdAt'])) ? raw['createdAt'] : null;
  const publishedAt = typeof raw['publishedAt'] === 'string' && !Number.isNaN(Date.parse(raw['publishedAt'])) ? raw['publishedAt'] : null;
  const hookHash = typeof raw['hookHash'] === 'string' && /^[a-f0-9]{64}$/.test(raw['hookHash']) ? raw['hookHash'] : null;
  return { id, name, status, trigger: readTrigger(raw['trigger'], where), nodes, edges, priority, ...(createdAt ? { createdAt } : {}), ...(publishedAt ? { publishedAt } : {}), ...(hookHash ? { hookHash } : {}) };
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
