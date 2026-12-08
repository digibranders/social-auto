/**
 * The engine of the visual WhatsApp flows: pure functions that start a run, take a person's answer or a timer tick, and say what to send
 * and where the run waits next. It does no I/O, so every step type is unit-tested without WhatsApp (whatsapp-flows.test.ts). The I/O
 * (loading, sending, saving) is whatsapp-flows-run.ts.
 *
 * A run is a session: the step it waits at, the variables collected so far, and what it waits for (the person's reply, or the clock after a
 * Delay). One person has at most one session. A run takes at most MAX_STEPS steps in one go, so a loop can never run away.
 */
import { fillBody, fillUrl, MAX_ANSWER } from './whatsapp-flow-io.js';
import {
  CONDITION_OPS,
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
  type ConditionOp,
  type FlowGraph,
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

export interface FlowSession {
  /** The person, as a phone number (digits). */
  contact: string;
  flowId: string;
  /** The step the run waits at. */
  nodeId: string;
  vars: Record<string, string>;
  waitingFor: 'reply' | 'timer';
  /** ISO time a Delay ends; only for waitingFor "timer". */
  resumeAt?: string;
  startedAt: string;
  updatedAt: string;
  /** Wrong answers given to the current question. */
  retries: number;
}

export type FlowAction =
  | { kind: 'text'; text: string }
  | { kind: 'buttons'; text: string; buttons: string[] }
  | { kind: 'template'; templateId: string; params: string[] }
  | { kind: 'assign'; assignee: string }
  | { kind: 'group'; group: string }
  | { kind: 'name'; name: string };

export type RunEnd = 'completed' | 'loop' | 'window' | 'invalid' | 'missing';

/**
 * A step that reaches outside (a web request, a sheet). The engine does no I/O: it stops the run here, filled in with the person's
 * variables, and the runner does the call and gives the outcome back to resumeAfterIo. `steps` is how many steps the run has taken, so the
 * safety stop counts them across the calls.
 */
export type FlowIo =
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
}

export interface RunContext {
  flow: FlowGraph;
  now: number;
  /** Whether a free-form message may be sent now (the person wrote in the last 24 hours). Template and bookkeeping steps work either way. */
  windowOpen: boolean;
}

export type FlowInput = { kind: 'text'; text: string } | { kind: 'timer' };

/* ───────────────────────── text and variables ───────────────────────── */

/** Puts variables into a text: {{name}} becomes its value, and one that is not known becomes empty. */
export const fillText = (text: string, vars: Readonly<Record<string, string>>): string => text.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_m, key: string) => Object.hasOwn(vars, key) ? (vars[key] as string) : '');

const KEYWORD_SPECIALS = /[.*+?^${}()|[\]\\]/g;
export const keywordMatches = (keywords: readonly string[], message: string): boolean => {
  const words = message.toLowerCase();
  return keywords.some((k) => new RegExp(`(^|[^\\p{L}\\p{N}])${k.replace(KEYWORD_SPECIALS, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(words));
};

const norm = (value: string): string => value.trim().toLowerCase();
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

/** Whether an answer fits the question, and what to keep in the variable. */
export function readAnswer(type: 'askText' | 'askNumber' | 'askEmail' | 'askPhone', answer: string): string | null {
  const text = answer.trim();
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
}

const waitAt = (walk: Walk, node: FlowNode, waitingFor: 'reply' | 'timer', resumeAt?: string): RunResult => ({
  session: { ...walk.session, nodeId: node.id, waitingFor, ...(resumeAt ? { resumeAt } : {}), retries: 0, updatedAt: iso(walk.ctx.now) },
  actions: walk.actions,
});
const over = (walk: Walk, ended: RunEnd): RunResult => ({ session: null, actions: walk.actions, ended });

const pause = (walk: Walk, node: FlowNode, io: FlowIo): RunResult => ({ session: { ...walk.session, nodeId: node.id, updatedAt: iso(walk.ctx.now) }, actions: walk.actions, io });

/** Follows the steps from `at` until the run has to wait or ends. `taken` is the number of steps already taken before (after a call). */
function walkFrom(walk: Walk, at: string | null, taken = 0): RunResult {
  let current = at;
  for (let steps = taken; ; steps++) {
    if (current === null) return over(walk, 'completed');
    if (steps >= MAX_STEPS) return over(walk, 'loop');
    const node = nodeById(walk.flow, current);
    if (!node) return over(walk, 'missing');
    const next = (port: string): string | null => edgeFrom(walk.flow, node.id, port)?.to ?? null;
    const vars = walk.session.vars;
    switch (node.type) {
      case 'start':
        current = next('next');
        break;
      case 'sendText':
        if (!walk.ctx.windowOpen) return over(walk, 'window');
        walk.actions.push({ kind: 'text', text: fillText(cfgString(node, 'text'), vars) });
        current = next('next');
        break;
      case 'sendButtons':
        if (!walk.ctx.windowOpen) return over(walk, 'window');
        walk.actions.push({ kind: 'buttons', text: fillText(cfgString(node, 'text'), vars), buttons: cfgButtons(node) });
        return waitAt(walk, node, 'reply');
      case 'sendTemplate':
        walk.actions.push({ kind: 'template', templateId: cfgString(node, 'templateId'), params: cfgParams(node).map((p) => fillText(p, vars)) });
        current = next('next');
        break;
      case 'askText':
      case 'askNumber':
      case 'askEmail':
      case 'askPhone':
        if (!walk.ctx.windowOpen) return over(walk, 'window');
        walk.actions.push({ kind: 'text', text: fillText(cfgString(node, 'question'), vars) });
        return waitAt(walk, node, 'reply');
      case 'askButtonOption':
        if (!walk.ctx.windowOpen) return over(walk, 'window');
        walk.actions.push({ kind: 'buttons', text: fillText(cfgString(node, 'question'), vars), buttons: cfgButtons(node) });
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
        if (name) {
          walk.actions.push({ kind: 'name', name });
          walk.session = { ...walk.session, vars: { ...walk.session.vars, name } };
        }
        current = next('next');
        break;
      }
      case 'assignToAgent':
        walk.actions.push({ kind: 'assign', assignee: cfgString(node, 'assignee') });
        current = next('next');
        break;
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
  const known = portsOf(node).map((p) => p.id);
  const port = known.includes(outcome.port) ? outcome.port : 'failed';
  const vars: Record<string, string> = { ...session.vars };
  for (const [name, value] of Object.entries(outcome.vars)) if (VARIABLE_NAME.test(name) && typeof value === 'string') vars[name] = value.slice(0, MAX_ANSWER);
  const walk: Walk = { flow: ctx.flow, ctx, session: { ...session, vars, nodeId: node.id, waitingFor: 'reply', updatedAt: iso(ctx.now) }, actions: [] };
  return walkFrom(walk, edgeFrom(ctx.flow, node.id, port)?.to ?? null, io.steps);
}

const newSession = (flow: FlowGraph, contact: { phone: string; name?: string | undefined }, now: number): FlowSession => ({
  contact: contact.phone,
  flowId: flow.id,
  nodeId: startNode(flow)?.id ?? '',
  vars: { name: contact.name ?? '', phone: contact.phone },
  waitingFor: 'reply',
  startedAt: iso(now),
  updatedAt: iso(now),
  retries: 0,
});

/** Starts a run for someone who just triggered the flow. */
export function startRun(flow: FlowGraph, contact: { phone: string; name?: string | undefined }, now: number, windowOpen = true): RunResult {
  const session = newSession(flow, contact, now);
  if (!startNode(flow)) return { session: null, actions: [], ended: 'missing' };
  return walkFrom({ flow, ctx: { flow, now, windowOpen }, session, actions: [] }, session.nodeId);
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
  const walk: Walk = { flow, ctx, session, actions: [] };
  const edge = (port: string): string | null => edgeFrom(flow, node.id, port)?.to ?? null;

  if (input.kind === 'timer') {
    if (session.waitingFor !== 'timer' || node.type !== 'delay') return { session, actions: [] };
    if (Date.parse(session.resumeAt ?? '') > ctx.now) return { session, actions: [] };
    const { resumeAt: _due, ...rest } = session;
    walk.session = { ...rest, waitingFor: 'reply', updatedAt: iso(ctx.now) };
    return walkFrom(walk, edge('next'));
  }
  if (session.waitingFor !== 'reply') return { session, actions: [] };

  const answer = input.text;
  const retry = (text: string, buttons?: string[]): RunResult => {
    if (session.retries >= MAX_RETRIES) return buttons ? over(walk, 'invalid') : walkFrom(walk, edge('invalid'));
    walk.actions.push(buttons ? { kind: 'buttons', text, buttons } : { kind: 'text', text });
    return { session: { ...session, retries: session.retries + 1, updatedAt: iso(ctx.now) }, actions: walk.actions };
  };

  if (isAskType(node.type)) {
    const value = readAnswer(node.type, answer);
    if (value === null) {
      const again = cfgString(node, 'retryText').trim() || cfgString(node, 'question');
      if (session.retries >= MAX_RETRIES) return walkFrom({ ...walk, session: { ...session, retries: 0 } }, edge('invalid'));
      return retry(fillText(again, session.vars));
    }
    const variable = cfgString(node, 'variable');
    walk.session = { ...session, vars: variable ? { ...session.vars, [variable]: value } : session.vars, retries: 0, updatedAt: iso(ctx.now) };
    return walkFrom(walk, edge('success'));
  }
  if (node.type === 'sendButtons' || node.type === 'askButtonOption') {
    const buttons = cfgButtons(node);
    const index = chosenButton(buttons, answer);
    if (index < 0) {
      const again = fillText(cfgString(node, node.type === 'sendButtons' ? 'text' : 'question'), session.vars);
      if (node.type === 'askButtonOption' && session.retries >= MAX_RETRIES) return walkFrom({ ...walk, session: { ...session, retries: 0 } }, edge('invalid'));
      if (!ctx.windowOpen) return over(walk, 'window');
      return retry(again, buttons);
    }
    const variable = cfgString(node, 'variable');
    walk.session = { ...session, vars: variable ? { ...session.vars, [variable]: buttons[index] as string } : session.vars, retries: 0, updatedAt: iso(ctx.now) };
    return walkFrom(walk, edge(`btn${index}`));
  }
  return { session, actions: [] };
}

/* ───────────────────────── choosing a flow ───────────────────────── */

/** The active flow that a message starts: the lowest priority number first. `known` is whether the sender was already a contact before this message. */
export function matchGraph(flows: readonly FlowGraph[], message: { text: string; known: boolean; typed: boolean }): FlowGraph | null {
  const ordered = flows.filter((f) => f.status === 'active').sort((a, b) => a.priority - b.priority);
  return (
    ordered.find((f) => {
      if (!startNode(f) || !f.trigger) return false;
      if (f.trigger.type === 'newContact') return !message.known;
      return message.typed && keywordMatches(f.trigger.keywords, message.text);
    }) ?? null
  );
}

/** A session that has waited too long is over: a reply wait expires 24 hours after its last activity, a Delay 24 hours after it was due. */
export function isExpired(session: FlowSession, now: number): boolean {
  const since = session.waitingFor === 'timer' && session.resumeAt ? Date.parse(session.resumeAt) : Date.parse(session.updatedAt);
  return !Number.isFinite(since) || now - since > SESSION_IDLE_MS;
}
