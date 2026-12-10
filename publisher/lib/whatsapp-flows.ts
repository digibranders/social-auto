/**
 * The engine of the visual WhatsApp flows: pure functions that start a run, take a person's answer or a timer tick, and say what to send
 * and where the run waits next. It does no I/O, so every step type is unit-tested without WhatsApp (whatsapp-flows.test.ts). The I/O
 * (loading, sending, saving) is whatsapp-flows-run.ts.
 *
 * A run is a session: the step it waits at, the variables collected so far, and what it waits for (the person's reply, or the clock after a
 * Delay). One person has at most one session. A run takes at most MAX_STEPS steps in one go, so a loop can never run away.
 */
import { readStepExtras } from './whatsapp-sequences.js';
import type { MediaChoice } from './whatsapp-template-shape.js';
import { checkTemplateUrl, fillBody, fillUrl, MAX_ANSWER } from './whatsapp-flow-io.js';
import { escapePattern, patternMatches } from './whatsapp-flow-match.js';
import { DATE_FORMATS, MEDIA_KINDS, dateTimeValue, isOpenAt, readCoordinate, readDate, readUrl, type DateFormat, type ListRow, type MediaKind } from './whatsapp-flow-blocks.js';
import {
  CAN_CONTINUE,
  CONDITION_OPS,
  DEFAULT_ATTEMPTS,
  branchesOf,
  isWaiting,
  VARIABLE_NAME,
  cfgButtons,
  cfgList,
  cfgParams,
  cfgString,
  edgeFrom,
  isAskType,
  nodeById,
  portsOf,
  startNode,
  type AskKind,
  type ConditionOp,
  type FlowGraph,
  type FlowTrigger,
  type FlowNode,
  type HttpMethod,
  type SaveAnswer,
  type SheetReturn,
} from './whatsapp-flow-model.js';

export { validateFlow, describeNode, problemNodeIds, reachable } from './whatsapp-flow-validate.js';
export type { ValidationContext } from './whatsapp-flow-validate.js';

export const MAX_STEPS = 25;
/** Wrong answers allowed to one question before the run takes its "invalid" output. */
export const MAX_RETRIES = 2;
export const SESSION_IDLE_MS = 24 * 3_600_000;
/** Times a run may move to another flow without the person writing in between, so flows cannot pass them round for ever. */
export const MAX_FLOW_HOPS = 10;

export interface FlowSession {
  /** The person, as a phone number (digits). */
  contact: string;
  flowId: string;
  /** The step the run waits at. */
  nodeId: string;
  vars: Record<string, string>;
  waitingFor: 'reply' | 'timer' | 'status';
  /** ISO time a Delay ends, or a Wait for Status gives up. */
  resumeAt?: string;
  /** The last message the run sent, which Wait for Status watches. */
  lastMessageId?: string;
  startedAt: string;
  updatedAt: string;
  /** Wrong answers given to the current question. */
  retries: number;
  /** Flows moved to by Go to Flow since the person last wrote. */
  hops?: number;
}

export type FlowAction =
  | { kind: 'text'; text: string; preview?: true }
  | { kind: 'buttons'; text: string; buttons: string[]; header?: string; footer?: string }
  | { kind: 'template'; templateId: string; params: string[]; media?: MediaChoice[]; offerHours?: number }
  | { kind: 'list'; text: string; button: string; rows: ListRow[] }
  /** `url` is null when the address filled in with the person's variables is not one that may be sent. */
  | { kind: 'media'; mediaKind: MediaKind; url: string | null; caption: string; filename: string }
  | { kind: 'location'; latitude: number; longitude: number; name: string; address: string }
  | { kind: 'locationRequest'; text: string }
  | { kind: 'assign'; assignee: string; mode?: 'roundRobin' | 'inbox'; pool?: string[] }
  | { kind: 'details'; removeGroup?: string; tags?: string[]; details?: Array<{ field: string; value: string }> }
  | { kind: 'group'; group: string }
  | { kind: 'name'; name: string };

export type RunEnd = 'completed' | 'loop' | 'window' | 'invalid' | 'missing' | 'failed';

/**
 * A step that reaches outside (a web request, a sheet). The engine does no I/O: it stops the run here, filled in with the person's
 * variables, and the runner does the call and gives the outcome back to resumeAfterIo. `steps` is how many steps the run has taken, so the
 * safety stop counts them across the calls.
 */
export type FlowIo =
  /** A send the run carries on from even when it fails: the runner says "sent" or "failed". */
  | { kind: 'send'; nodeId: string; steps: number; action: FlowAction }
  | { kind: 'http'; nodeId: string; steps: number; method: HttpMethod; /** Null when the address cannot be made (a variable in the host). */ url: string | null; connectionId: string; body?: string; saveAs: SaveAnswer[] }
  | { kind: 'sheetsAppend'; nodeId: string; steps: number; connectionId: string; spreadsheetId: string; sheet: string; values: string[] }
  | { kind: 'sheetsLookup'; nodeId: string; steps: number; connectionId: string; spreadsheetId: string; sheet: string; column: string; value: string; returns: SheetReturn[] };

/** What the call came to: the exit to take ("success", "failed", "found", "notFound") and the variables it gives. */
export interface IoOutcome {
  port: string;
  vars: Readonly<Record<string, string>>;
}

export interface RunResult {
  /** The run's state after this, or null when it is over. */
  session: FlowSession | null;
  actions: FlowAction[];
  /** Set when the run stopped at a step that reaches outside: do it, then call resumeAfterIo. The actions above are sent first. */
  io?: FlowIo;
  /** Why it is over, when it is. */
  ended?: RunEnd;
  /** The steps gone through, in order, for the history. */
  trail?: string[];
  /** The variables as they stood when the run ended (a run still going keeps them in `session`). */
  vars?: Record<string, string>;
}

export interface RunContext {
  flow: FlowGraph;
  now: number;
  /** Whether a free-form message may be sent now (the person wrote in the last 24 hours). Template and bookkeeping steps work either way. */
  windowOpen: boolean;
  /** The client's flows, for Go to Flow. */
  flows?: readonly FlowGraph[];
}

/** What a person sent with their words: the kind of message, a file, or a place. */
export interface Answer {
  text: string;
  type?: string;
  media?: { id: string; mime: string; name?: string } | undefined;
  location?: { latitude: number; longitude: number } | undefined;
}

/** A timer tick may bring what Meta last said about the run's last message. */
export type FlowInput = ({ kind: 'text' } & Answer) | { kind: 'timer'; status?: string | undefined };

/* ───────────────────────── text and variables ───────────────────────── */

/** Puts variables into a text: {{name}} becomes its value, and one that is not known becomes empty. */
export const fillText = (text: string, vars: Readonly<Record<string, string>>): string => text.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_m, key: string) => Object.hasOwn(vars, key) ? (vars[key] as string) : '');

const KEYWORD_SPECIALS = /[.*+?^${}()|[\]\\]/g;
export const keywordMatches = (keywords: readonly string[], message: string): boolean => {
  const words = message.toLowerCase();
  return keywords.some((k) => new RegExp(`(^|[^\\p{L}\\p{N}])${k.replace(KEYWORD_SPECIALS, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(words));
};

const norm = (value: string): string => value.trim().toLowerCase();

function triggerMatches(trigger: Extract<FlowTrigger, { type: 'keywords' }>, message: string): boolean {
  if (trigger.regex) return patternMatches(trigger.keywords, message.trim(), trigger.caseSensitive === true);
  return trigger.keywords.some((keyword) => {
    const own = trigger.options && Object.hasOwn(trigger.options, keyword) ? trigger.options[keyword] : undefined;
    const { match, caseSensitive } = own ?? trigger;
    const said = caseSensitive ? message.trim() : norm(message);
    if (match === 'exact') return said === keyword;
    const start = match === 'startsWith' ? '^' : '(^|[^\\p{L}\\p{N}])';
    return new RegExp(`${start}${escapePattern(keyword)}($|[^\\p{L}\\p{N}])`, 'u').test(said);
  });
}
const asNumber = (value: string): number | null => {
  const n = Number(value.trim().replace(',', '.'));
  return value.trim() !== '' && Number.isFinite(n) ? n : null;
};

export function evaluateCondition(op: ConditionOp, actual: string, expected: string): boolean {
  switch (op) {
    case 'equals':
      return norm(actual) === norm(expected);
    case 'notEquals':
      return norm(actual) !== norm(expected);
    case 'contains':
      return norm(expected) !== '' && norm(actual).includes(norm(expected));
    case 'isEmpty':
      return actual.trim() === '';
    case 'greaterThan':
    case 'lessThan': {
      const a = asNumber(actual);
      const b = asNumber(expected);
      if (a === null || b === null) return false;
      return op === 'greaterThan' ? a > b : a < b;
    }
  }
}

/* ───────────────────────── answers ───────────────────────── */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Whether an answer fits the question, and what to keep in the variable. `words` are the ones Ask Keyword accepts. */
export function readAnswer(type: AskKind, answer: string, more: Omit<Answer, 'text'> = {}, words: readonly string[] = []): string | null {
  const text = answer.trim();
  if (type === 'askFile') return more.media ? (more.media.name ?? more.media.id) : null;
  if (type === 'askLocation') return more.location ? `${more.location.latitude},${more.location.longitude}` : null;
  if (!text) return null;
  switch (type) {
    case 'askText':
      return text.length <= 500 ? text : null;
    case 'askNumber':
      return /^-?\d+([.,]\d+)?$/.test(text) ? text.replace(',', '.') : null;
    case 'askEmail':
      return text.length <= 254 && EMAIL.test(text) ? text.toLowerCase() : null;
    case 'askPhone': {
      const digits = text.replace(/[^\d]/g, '');
      return /^[+\d][\d\s().-]*$/.test(text) && digits.length >= 7 && digits.length <= 15 ? digits : null;
    }
    case 'askDate':
      return readDate(text);
    case 'askUrl':
      return readUrl(text);
    case 'askKeyword':
      return words.find((w) => w !== '' && norm(w) === norm(text)) ?? null;
  }
}

/** The button a reply chose: its words, not case sensitive. */
export const chosenButton = (buttons: readonly string[], answer: string): number => buttons.findIndex((b) => norm(b) === norm(answer));

/* ───────────────────────── walking ───────────────────────── */

const iso = (ms: number): string => new Date(ms).toISOString();

interface Walk {
  flow: FlowGraph;
  ctx: RunContext;
  session: FlowSession;
  actions: FlowAction[];
  trail: string[];
  /** The Start output the run leaves by. */
  startPort?: string;
}

const waitAt = (walk: Walk, node: FlowNode, waitingFor: FlowSession['waitingFor'], resumeAt?: string): RunResult => ({
  session: { ...walk.session, nodeId: node.id, waitingFor, ...(resumeAt ? { resumeAt } : {}), retries: 0, updatedAt: iso(walk.ctx.now) },
  actions: walk.actions,
  trail: walk.trail,
});
const over = (walk: Walk, ended: RunEnd): RunResult => ({ session: null, actions: walk.actions, ended, trail: walk.trail, vars: walk.session.vars });

const pause = (walk: Walk, node: FlowNode, io: FlowIo): RunResult => ({ session: { ...walk.session, nodeId: node.id, updatedAt: iso(walk.ctx.now) }, actions: walk.actions, io, trail: walk.trail });

/** Queues a step's message. When the step carries on after a failure the run stops here until the runner says how it went. */
function emit(walk: Walk, node: FlowNode, steps: number, action: FlowAction): RunResult | null {
  if (CAN_CONTINUE.has(node.type) && node.config['continueOnFail'] === true) return pause(walk, node, { kind: 'send', nodeId: node.id, steps: steps + 1, action });
  walk.actions.push(action);
  return null;
}

const framing = (node: FlowNode, vars: Readonly<Record<string, string>>): { header?: string; footer?: string } => {
  const header = fillText(cfgString(node, 'header'), vars);
  const footer = fillText(cfgString(node, 'footer'), vars);
  return { ...(header ? { header } : {}), ...(footer ? { footer } : {}) };
};

/** A template value with {{variables}} and the sequence style $first_name filled in. */
const FIELD_TOKEN = /\$(?:(first_name|last_name|phone_number|email|company|tags)(?![A-Za-z0-9_])|(cf_[\p{L}\p{N}_]+))/gu;
const templateValue = (value: string, vars: Readonly<Record<string, string>>): string =>
  fillText(value, vars).replace(FIELD_TOKEN, (_m, standard: string | undefined, own: string | undefined) => vars[standard === 'phone_number' ? 'phone' : (standard ?? (own as string))] ?? '').trim();

/** Follows the steps from `at` until the run has to wait or ends. `taken` is the number of steps already taken before (after a call). */
function walkFrom(walk: Walk, at: string | null, taken = 0): RunResult {
  let current = at;
  for (let steps = taken; ; steps++) {
    if (current === null) return over(walk, 'completed');
    if (steps >= MAX_STEPS) return over(walk, 'loop');
    const node = nodeById(walk.flow, current);
    if (!node) return over(walk, 'missing');
    if (node.type !== 'start') walk.trail.push(node.id);
    const next = (port: string): string | null => edgeFrom(walk.flow, node.id, port)?.to ?? null;
    const vars = walk.session.vars;
    switch (node.type) {
      case 'start':
        current = next(branchesOf(node.config).length ? (walk.startPort ?? 'btn0') : 'next');
        break;
      case 'sendText': {
        if (!walk.ctx.windowOpen) return over(walk, 'window');
        const stop = emit(walk, node, steps, { kind: 'text', text: fillText(cfgString(node, 'text'), vars), ...(node.config['previewUrl'] === true ? { preview: true as const } : {}) });
        if (stop) return stop;
        current = next('next');
        break;
      }
      case 'sendButtons': {
        if (!walk.ctx.windowOpen) return over(walk, 'window');
        const stop = emit(walk, node, steps, { kind: 'buttons', text: fillText(cfgString(node, 'text'), vars), buttons: cfgButtons(node), ...framing(node, vars) });
        return stop ?? waitAt(walk, node, 'reply');
      }
      case 'sendTemplate': {
        const backups = cfgList(node, 'backups');
        const stop = emit(walk, node, steps, { kind: 'template', templateId: cfgString(node, 'templateId'), params: cfgParams(node).map((p, i) => templateValue(p, vars) || (backups[i] ?? '')), ...readStepExtras(node.config) });
        if (stop) return stop;
        current = next('next');
        break;
      }
      case 'waitForStatus': {
        const minutes = typeof node.config['minutes'] === 'number' ? (node.config['minutes'] as number) : 1;
        return waitAt(walk, node, 'status', iso(walk.ctx.now + Math.max(1, minutes) * 60_000));
      }
      case 'askText':
      case 'askNumber':
      case 'askEmail':
      case 'askPhone':
      case 'askDate':
      case 'askKeyword':
      case 'askUrl':
      case 'askFile':
      case 'askLocation':
        if (!walk.ctx.windowOpen) return over(walk, 'window');
        walk.actions.push({ kind: node.type === 'askLocation' ? 'locationRequest' : 'text', text: fillText(cfgString(node, 'question'), vars) });
        return waitAt(walk, node, 'reply');
      case 'sendList':
      case 'askListOption': {
        if (!walk.ctx.windowOpen) return over(walk, 'window');
        const stop = emit(walk, node, steps, listAction(node, vars));
        return stop ?? waitAt(walk, node, 'reply');
      }
      case 'sendMedia': {
        if (!walk.ctx.windowOpen) return over(walk, 'window');
        const mediaKind = MEDIA_KINDS.find((k) => k === cfgString(node, 'mediaKind')) ?? 'image';
        const url = fillUrl(cfgString(node, 'url'), vars);
        const stop = emit(walk, node, steps, { kind: 'media', mediaKind, url: url !== null && checkTemplateUrl(url) === null ? url : null, caption: fillText(cfgString(node, 'caption'), vars), filename: fillText(cfgString(node, 'filename'), vars) });
        if (stop) return stop;
        current = next('next');
        break;
      }
      case 'sendLocation': {
        if (!walk.ctx.windowOpen) return over(walk, 'window');
        const latitude = readCoordinate(cfgString(node, 'latitude'), 90);
        const longitude = readCoordinate(cfgString(node, 'longitude'), 180);
        if (latitude === null || longitude === null) return over(walk, 'invalid');
        const stop = emit(walk, node, steps, { kind: 'location', latitude, longitude, name: fillText(cfgString(node, 'name'), vars), address: fillText(cfgString(node, 'address'), vars) });
        if (stop) return stop;
        current = next('next');
        break;
      }
      case 'switch': {
        const actual = norm(vars[cfgString(node, 'variable')] ?? '');
        const index = cfgList(node, 'cases').findIndex((value) => norm(value) === actual);
        current = (index < 0 ? null : next(`case${index}`)) ?? next('default');
        break;
      }
      case 'businessHours': {
        const days = Array.isArray(node.config['days']) ? (node.config['days'] as unknown[]).filter((d): d is number => typeof d === 'number') : [];
        const open = isOpenAt({ timezone: cfgString(node, 'timezone'), days, from: cfgString(node, 'from'), to: cfgString(node, 'to') }, walk.ctx.now);
        current = next(open ? 'open' : 'closed');
        break;
      }
      case 'dateTime': {
        const name = cfgString(node, 'variable');
        const format: DateFormat = DATE_FORMATS.find((f) => f === cfgString(node, 'format')) ?? 'date';
        if (name) walk.session = { ...walk.session, vars: { ...vars, [name]: dateTimeValue(format, cfgString(node, 'timezone'), walk.ctx.now) } };
        current = next('next');
        break;
      }
      case 'goToFlow': {
        const target = walk.ctx.flows?.find((f) => f.id === cfgString(node, 'flowId') && f.status === 'active');
        const entry = target ? startNode(target) : undefined;
        if (!target || !entry) return over(walk, 'missing');
        const hops = (walk.session.hops ?? 0) + 1;
        if (hops > MAX_FLOW_HOPS) return over(walk, 'loop');
        walk.flow = target;
        walk.session = { ...walk.session, flowId: target.id, nodeId: entry.id, hops };
        current = entry.id;
        break;
      }
      case 'askButtonOption':
        if (!walk.ctx.windowOpen) return over(walk, 'window');
        walk.actions.push({ kind: 'buttons', text: fillText(cfgString(node, 'question'), vars), buttons: cfgButtons(node), ...framing(node, vars) });
        return waitAt(walk, node, 'reply');
      case 'condition': {
        const op = (CONDITION_OPS as readonly string[]).includes(cfgString(node, 'op')) ? (cfgString(node, 'op') as ConditionOp) : 'equals';
        current = next(evaluateCondition(op, vars[cfgString(node, 'variable')] ?? '', fillText(cfgString(node, 'value'), vars)) ? 'true' : 'false');
        break;
      }
      case 'setVariable': {
        const name = cfgString(node, 'name');
        if (name) walk.session = { ...walk.session, vars: { ...vars, [name]: fillText(cfgString(node, 'value'), vars) } };
        current = next('next');
        break;
      }
      case 'delay': {
        const minutes = typeof node.config['minutes'] === 'number' ? (node.config['minutes'] as number) : 0;
        return waitAt(walk, node, 'timer', iso(walk.ctx.now + Math.max(1, minutes) * 60_000));
      }
      case 'updateContact': {
        const group = cfgString(node, 'addToGroup');
        const name = fillText(cfgString(node, 'name'), vars).trim();
        if (group) walk.actions.push({ kind: 'group', group });
        const removeGroup = cfgString(node, 'removeFromGroup');
        const tags = cfgList(node, 'tags').map((t) => fillText(t, vars).trim()).filter(Boolean);
        const details = cfgPairs<{ field: string; value: string }>(node, 'details', 'field', 'value').map((d) => ({ field: d.field, value: fillText(d.value, vars).trim() })).filter((d) => d.value);
        if (removeGroup || tags.length || details.length) walk.actions.push({ kind: 'details', ...(removeGroup ? { removeGroup } : {}), ...(tags.length ? { tags } : {}), ...(details.length ? { details } : {}) });
        if (name) {
          walk.actions.push({ kind: 'name', name });
          walk.session = { ...walk.session, vars: { ...walk.session.vars, name } };
        }
        current = next('next');
        break;
      }
      case 'assignToAgent': {
        const message = fillText(cfgString(node, 'message'), vars);
        if (message && walk.ctx.windowOpen) walk.actions.push({ kind: 'text', text: message });
        const mode = cfgString(node, 'mode');
        const pool = cfgList(node, 'pool');
        walk.actions.push({ kind: 'assign', assignee: cfgString(node, 'assignee'), ...(mode === 'roundRobin' || mode === 'inbox' ? { mode, pool } : {}) });
        current = next('next');
        break;
      }
      case 'httpRequest': {
        const method = cfgString(node, 'method') as HttpMethod;
        const body = method !== 'GET' && cfgString(node, 'body').trim() ? fillBody(cfgString(node, 'body'), vars) : undefined;
        return pause(walk, node, { kind: 'http', nodeId: node.id, steps: steps + 1, method, url: fillUrl(cfgString(node, 'url'), vars), connectionId: cfgString(node, 'connectionId'), ...(body !== undefined ? { body } : {}), saveAs: cfgPairs<SaveAnswer>(node, 'saveAs', 'variable', 'path') });
      }
      case 'sheetsAddRow':
        return pause(walk, node, { kind: 'sheetsAppend', nodeId: node.id, steps: steps + 1, connectionId: cfgString(node, 'connectionId'), spreadsheetId: cfgString(node, 'spreadsheetId'), sheet: cfgString(node, 'sheet'), values: cfgList(node, 'values').map((v) => fillText(v, vars)) });
      case 'sheetsLookup':
        return pause(walk, node, { kind: 'sheetsLookup', nodeId: node.id, steps: steps + 1, connectionId: cfgString(node, 'connectionId'), spreadsheetId: cfgString(node, 'spreadsheetId'), sheet: cfgString(node, 'sheet'), column: cfgString(node, 'column'), value: fillText(cfgString(node, 'value'), vars), returns: cfgPairs<SheetReturn>(node, 'returns', 'variable', 'column') });
      case 'jumpTo':
        current = cfgString(node, 'nodeId') || null;
        break;
      case 'end':
        return over(walk, 'completed');
    }
  }
}

/** The rows of a list step, as written. */
const cfgRows = (node: FlowNode): ListRow[] =>
  (Array.isArray(node.config['rows']) ? (node.config['rows'] as unknown[]) : []).map((row) => {
    const entry = typeof row === 'object' && row !== null ? (row as Record<string, unknown>) : {};
    return { title: typeof entry['title'] === 'string' ? entry['title'] : '', description: typeof entry['description'] === 'string' ? entry['description'] : '' };
  });

const listAction = (node: FlowNode, vars: Readonly<Record<string, string>>): FlowAction => ({
  kind: 'list',
  text: fillText(cfgString(node, node.type === 'sendList' ? 'text' : 'question'), vars),
  button: cfgString(node, 'button'),
  rows: cfgRows(node),
});

const cfgPairs = <T>(node: FlowNode, key: string, a: string, b: string): T[] =>
  (Array.isArray(node.config[key]) ? (node.config[key] as unknown[]) : []).flatMap((entry) =>
    typeof entry === 'object' && entry !== null && typeof (entry as Record<string, unknown>)[a] === 'string' && typeof (entry as Record<string, unknown>)[b] === 'string' ? [{ [a]: (entry as Record<string, string>)[a], [b]: (entry as Record<string, string>)[b] } as T] : [],
  );

/**
 * Carries on after a step that reaches outside: keeps the variables the call gave (valid names only, each cut to 500 characters), and
 * follows the exit it came to. An exit the step does not have is taken as its "failed" exit. Nothing connected there ends the run.
 */
export function resumeAfterIo(session: FlowSession, io: FlowIo, outcome: IoOutcome, ctx: RunContext): RunResult {
  const node = nodeById(ctx.flow, io.nodeId);
  if (!node) return { session: null, actions: [], ended: 'missing' };
  if (io.kind === 'send') {
    const walk: Walk = { flow: ctx.flow, ctx, session: { ...session, nodeId: node.id, waitingFor: 'reply', updatedAt: iso(ctx.now) }, actions: [], trail: [] };
    const failed = outcome.port === 'failed';
    if (!failed && isWaiting(node.type)) return waitAt(walk, node, 'reply');
    const to = (port: string): string | undefined => edgeFrom(ctx.flow, node.id, port)?.to;
    const target = failed ? (to('failed') ?? (isWaiting(node.type) ? undefined : to('next'))) : to('next');
    if (target === undefined && failed) return over(walk, 'failed');
    return walkFrom(walk, target ?? null, io.steps);
  }
  const known = portsOf(node).map((p) => p.id);
  const port = known.includes(outcome.port) ? outcome.port : 'failed';
  const vars: Record<string, string> = { ...session.vars };
  for (const [name, value] of Object.entries(outcome.vars)) if (VARIABLE_NAME.test(name) && typeof value === 'string') vars[name] = value.slice(0, MAX_ANSWER);
  const walk: Walk = { flow: ctx.flow, ctx, session: { ...session, vars, nodeId: node.id, waitingFor: 'reply', updatedAt: iso(ctx.now) }, actions: [], trail: [] };
  return walkFrom(walk, edgeFrom(ctx.flow, node.id, port)?.to ?? null, io.steps);
}

/** Who a run is for. `fields` are more of their saved details, such as first_name, usable as {{variables}}. */
export interface RunContact {
  phone: string;
  name?: string | undefined;
  fields?: Readonly<Record<string, string>>;
}

const newSession = (flow: FlowGraph, contact: RunContact, now: number): FlowSession => ({
  contact: contact.phone,
  flowId: flow.id,
  nodeId: startNode(flow)?.id ?? '',
  vars: { ...contact.fields, name: contact.name ?? '', phone: contact.phone },
  waitingFor: 'reply',
  startedAt: iso(now),
  updatedAt: iso(now),
  retries: 0,
});

/** Starts a run for someone who just triggered the flow. */
export function startRun(flow: FlowGraph, contact: RunContact, now: number, windowOpen = true, flows: readonly FlowGraph[] = [flow], startPort?: string): RunResult {
  const session = newSession(flow, contact, now);
  if (!startNode(flow)) return { session: null, actions: [], ended: 'missing' };
  return walkFrom({ flow, ctx: { flow, flows, now, windowOpen }, session, actions: [], trail: [], ...(startPort ? { startPort } : {}) }, session.nodeId);
}

/**
 * Takes the next input of a run. A person's reply is the answer to the question the run waits at (buttons, or a typed answer); a
 * timer tick resumes a Delay that is due. Anything that does not fit (a reply while a Delay runs, a tick before the time) leaves the
 * session as it was.
 */
export function advance(session: FlowSession, input: FlowInput, ctx: RunContext): RunResult {
  const flow = ctx.flow;
  const node = nodeById(flow, session.nodeId);
  if (!node) return { session: null, actions: [], ended: 'missing' };
  const walk: Walk = { flow, ctx, session, actions: [], trail: [] };
  const edge = (port: string): string | null => edgeFrom(flow, node.id, port)?.to ?? null;

  if (input.kind === 'timer' && node.type === 'waitForStatus') {
    if (session.waitingFor !== 'status') return { session, actions: [] };
    const wanted = cfgString(node, 'status') === 'read' ? ['read'] : ['delivered', 'read'];
    const reached = input.status !== undefined && wanted.includes(input.status);
    if (!reached && input.status !== 'failed' && Date.parse(session.resumeAt ?? '') > ctx.now) return { session, actions: [] };
    const { resumeAt: _due, ...rest } = session;
    walk.session = { ...rest, waitingFor: 'reply', updatedAt: iso(ctx.now) };
    return walkFrom(walk, edge(reached ? 'reached' : 'timeout'));
  }
  if (input.kind === 'timer') {
    if (session.waitingFor !== 'timer' || node.type !== 'delay') return { session, actions: [] };
    if (Date.parse(session.resumeAt ?? '') > ctx.now) return { session, actions: [] };
    const { resumeAt: _due, ...rest } = session;
    walk.session = { ...rest, waitingFor: 'reply', updatedAt: iso(ctx.now) };
    return walkFrom(walk, edge('next'));
  }
  if (session.waitingFor !== 'reply') return { session, actions: [] };

  const answer = input.text;
  // The person wrote, so the count of flows passed through starts again.
  const { hops: _hops, ...heard } = session;
  walk.session = heard;
  const retry = (again: FlowAction): RunResult => {
    walk.actions.push(again);
    return { session: { ...heard, retries: session.retries + 1, updatedAt: iso(ctx.now) }, actions: walk.actions };
  };
  const keep = (value: string, port: string): RunResult => {
    const variable = cfgString(node, 'variable');
    walk.session = { ...heard, vars: variable ? { ...heard.vars, [variable]: value } : heard.vars, retries: 0, updatedAt: iso(ctx.now) };
    return walkFrom(walk, edge(port));
  };
  const giveUp = (): RunResult => walkFrom({ ...walk, session: { ...heard, retries: 0 } }, edge('invalid'));

  if (isAskType(node.type)) {
    const value = readAnswer(node.type, answer, input, cfgList(node, 'keywords'));
    if (value !== null) return keep(value, 'success');
    if (session.retries >= triesOf(node) - 1) return giveUp();
    const again = fillText(cfgString(node, 'retryText').trim() || cfgString(node, 'question'), session.vars);
    return retry({ kind: node.type === 'askLocation' ? 'locationRequest' : 'text', text: again });
  }
  const isList = node.type === 'sendList' || node.type === 'askListOption';
  if (isList || node.type === 'sendButtons' || node.type === 'askButtonOption') {
    const choices = isList ? cfgRows(node).map((r) => r.title) : cfgButtons(node);
    const index = chosenButton(choices, answer);
    if (index >= 0) return keep(choices[index] as string, `${isList ? 'row' : 'btn'}${index}`);
    const asks = node.type === 'askButtonOption' || node.type === 'askListOption';
    if (node.type === 'askButtonOption' && edge('other') !== null && answer.trim()) return keep(answer.trim().slice(0, MAX_ANSWER), 'other');
    if (session.retries >= triesOf(node) - 1) return asks ? giveUp() : over(walk, 'invalid');
    if (!ctx.windowOpen) return over(walk, 'window');
    const words = cfgString(node, 'retryText').trim() || cfgString(node, node.type === 'sendButtons' ? 'text' : 'question');
    return retry(isList ? listAction(node, session.vars) : { kind: 'buttons', text: fillText(words, session.vars), buttons: choices, ...framing(node, session.vars) });
  }
  return { session, actions: [] };
}

/* ───────────────────────── choosing a flow ───────────────────────── */

const triesOf = (node: FlowNode): number => (typeof node.config['maxAttempts'] === 'number' ? (node.config['maxAttempts'] as number) : DEFAULT_ATTEMPTS);

export interface Opening {
  text: string;
  /** Whether the sender was already a contact before this message. */
  known: boolean;
  typed: boolean;
  /** The template whose quick-reply button this message is, when it is one. */
  repliedTemplateId?: string | undefined;
  /** The message came from a Click-to-WhatsApp ad, and which one when Meta said. */
  fromAd?: boolean | undefined;
  adId?: string | undefined;
}

/** The Start output a button reply takes in this flow, or null when it is not one of the flow's buttons. */
export function branchPort(flow: FlowGraph, message: Opening): string | null {
  const start = startNode(flow);
  if (!start || flow.trigger?.type !== 'templateButton' || !message.repliedTemplateId) return null;
  const index = branchesOf(start.config).findIndex((b) => b.templateId === message.repliedTemplateId && norm(b.button) === norm(message.text));
  return index < 0 || !edgeFrom(flow, start.id, `btn${index}`) ? null : `btn${index}`;
}

/**
 * The active flow that a message starts. A tapped template button wins over everything, then an ad arrival (a listed ad before "any ad");
 * then the lowest priority number first. Flows that
 * start from a contact change, a web address or as the fallback are not started by this.
 */
export function matchGraph(flows: readonly FlowGraph[], message: Opening): FlowGraph | null {
  const ordered = flows.filter((f) => f.status === 'active').sort((a, b) => a.priority - b.priority);
  const tapped = ordered.find((f) => branchPort(f, message) !== null);
  if (tapped) return tapped;
  if (message.fromAd) {
    const ads = ordered.flatMap((flow) => (startNode(flow) && flow.trigger?.type === 'ad' ? [{ flow, ids: flow.trigger.adIds }] : []));
    const ad = ads.find((a) => message.adId !== undefined && a.ids?.includes(message.adId)) ?? ads.find((a) => a.ids === undefined);
    if (ad) return ad.flow;
  }
  return (
    ordered.find((f) => {
      if (!startNode(f) || !f.trigger) return false;
      if (f.trigger.type === 'newContact') return !message.known;
      if (f.trigger.type === 'anyMessage') return true;
      return f.trigger.type === 'keywords' && message.typed && triggerMatches(f.trigger, message.text);
    }) ?? null
  );
}

/** A session that has waited too long is over: a reply wait expires 24 hours after its last activity, a Delay or a status wait 24 hours after it was due. */
export function isExpired(session: FlowSession, now: number): boolean {
  const since = session.waitingFor !== 'reply' && session.resumeAt ? Date.parse(session.resumeAt) : Date.parse(session.updatedAt);
  return !Number.isFinite(since) || now - since > SESSION_IDLE_MS;
}
