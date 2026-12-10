/**
 * Where each person is in a visual flow, kept per client in its own file (whatsapp-flow-sessions-<client>.json) apart from the customer
 * book, so a run that moves along never competes with a contact import for the same file. One person has at most one session.
 */
import type { Watch } from './whatsapp-flow-conditions.js';
import { isExpired, type FlowSession } from './whatsapp-flows.js';

export const MAX_SESSIONS = 5000;

/** The newest runs kept for the history, and the most entries kept of each. */
export const MAX_RUNS = 300;
export const MAX_RUN_ENTRIES = 40;
const MAX_ENTRY_TEXT = 200;
const MAX_VARS = 20;

export const RUN_STATUSES = ['running', 'completed', 'failed', 'stopped'] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** One thing that happened in a run: a step reached, a message sent or not, or what the person wrote. */
export interface RunEntry {
  at: string;
  kind: 'step' | 'sent' | 'failed' | 'answer';
  text: string;
  messageId?: string;
}

/** One person's way through one flow, kept after it is over. */
export interface FlowRun {
  id: string;
  flowId: string;
  contact: string;
  startedAt: string;
  updatedAt: string;
  status: RunStatus;
  /** Why it failed or was stopped, in plain words. */
  reason?: string;
  vars: Record<string, string>;
  entries: RunEntry[];
}

export interface SessionsFile {
  sessions: FlowSession[];
  /** Oldest first. */
  history?: FlowRun[];
  /** What each "contact added or changed" rule saw the last time, by rule (lib/whatsapp-flow-conditions.ts). */
  watch?: Record<string, Watch>;
}

export const runId = (session: Pick<FlowSession, 'contact' | 'startedAt'>): string => `${session.contact}-${Date.parse(session.startedAt)}`;

/** Adds to a run's record, or starts it. The newest entries of a long run and the newest runs are kept. */
export function recordRun(file: SessionsFile, run: Omit<FlowRun, 'entries'> & { entries: readonly RunEntry[] }): SessionsFile {
  const history = file.history ?? [];
  const before = history.find((r) => r.id === run.id);
  const vars = Object.fromEntries(Object.entries(run.vars).slice(-MAX_VARS).map(([k, v]) => [k, v.slice(0, MAX_ENTRY_TEXT)]));
  const entries = [...(before?.entries ?? []), ...run.entries.map((e) => ({ ...e, text: e.text.slice(0, MAX_ENTRY_TEXT) }))].slice(-MAX_RUN_ENTRIES);
  const next: FlowRun = { ...before, ...run, vars: Object.keys(vars).length ? vars : (before?.vars ?? {}), entries };
  const others = before ? history.map((r) => (r.id === run.id ? next : r)) : [...history, next];
  return { ...file, history: others.slice(-MAX_RUNS) };
}

/** A run that was ended from outside (STOP, a person taking over). */
export function stopRun(file: SessionsFile, contact: string, reason: string, now: number): SessionsFile {
  const session = file.sessions.find((s) => s.contact === contact);
  if (!session) return file;
  return recordRun(file, { id: runId(session), flowId: session.flowId, contact, startedAt: session.startedAt, updatedAt: new Date(now).toISOString(), status: 'stopped', reason, vars: session.vars, entries: [] });
}

function readRuns(raw: unknown): FlowRun[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(-MAX_RUNS).flatMap((r): FlowRun[] => {
    if (!isRecord(r) || typeof r['id'] !== 'string' || typeof r['flowId'] !== 'string' || typeof r['contact'] !== 'string' || !isTime(r['startedAt']) || !isTime(r['updatedAt'])) return [];
    const status = RUN_STATUSES.find((s) => s === r['status']) ?? 'stopped';
    const vars = isRecord(r['vars']) ? Object.fromEntries(Object.entries(r['vars']).flatMap(([k, v]): [string, string][] => (typeof v === 'string' ? [[k, v]] : []))) : {};
    const entries = (Array.isArray(r['entries']) ? r['entries'] : []).flatMap((e): RunEntry[] => {
      if (!isRecord(e) || !isTime(e['at']) || typeof e['text'] !== 'string') return [];
      const kind = (['step', 'sent', 'failed', 'answer'] as const).find((k) => k === e['kind']);
      return kind ? [{ at: e['at'], kind, text: e['text'], ...(typeof e['messageId'] === 'string' ? { messageId: e['messageId'] } : {}) }] : [];
    });
    return [{ id: r['id'], flowId: r['flowId'], contact: r['contact'], startedAt: r['startedAt'], updatedAt: r['updatedAt'], status, ...(typeof r['reason'] === 'string' ? { reason: r['reason'] } : {}), vars, entries }];
  });
}

function readWatch(raw: unknown): Record<string, Watch> {
  if (!isRecord(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).flatMap(([rule, w]): [string, Watch][] => {
      if (!isRecord(w) || !isTime(w['since']) || !isRecord(w['seen'])) return [];
      return [[rule, { since: w['since'], seen: Object.fromEntries(Object.entries(w['seen']).flatMap(([id, print]): [string, string][] => (typeof print === 'string' ? [[id, print]] : []))) }]];
    }),
  );
}

export const EMPTY_SESSIONS: SessionsFile = { sessions: [] };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));

export function parseSessionsFile(raw: unknown): SessionsFile {
  if (!isRecord(raw)) throw new Error('whatsapp-flow-sessions.json must be an object');
  const list = raw['sessions'] === undefined ? [] : raw['sessions'];
  if (!Array.isArray(list)) throw new Error('whatsapp-flow-sessions.json: "sessions" must be an array');
  const seen = new Set<string>();
  const sessions: FlowSession[] = [];
  for (const entry of list) {
    if (!isRecord(entry) || typeof entry['contact'] !== 'string' || typeof entry['flowId'] !== 'string' || typeof entry['nodeId'] !== 'string') continue;
    if (!isTime(entry['startedAt']) || !isTime(entry['updatedAt']) || seen.has(entry['contact'])) continue;
    const waitingFor = entry['waitingFor'] === 'timer' || entry['waitingFor'] === 'status' ? entry['waitingFor'] : 'reply';
    const vars: Record<string, string> = {};
    if (isRecord(entry['vars'])) for (const [k, v] of Object.entries(entry['vars'])) if (typeof v === 'string') vars[k] = v.slice(0, 1024);
    seen.add(entry['contact']);
    sessions.push({
      contact: entry['contact'],
      flowId: entry['flowId'],
      nodeId: entry['nodeId'],
      vars,
      waitingFor,
      ...(waitingFor !== 'reply' && isTime(entry['resumeAt']) ? { resumeAt: entry['resumeAt'] } : {}),
      ...(typeof entry['lastMessageId'] === 'string' ? { lastMessageId: entry['lastMessageId'] } : {}),
      startedAt: entry['startedAt'],
      updatedAt: entry['updatedAt'],
      retries: typeof entry['retries'] === 'number' && entry['retries'] >= 0 ? Math.floor(entry['retries']) : 0,
      ...(typeof entry['hops'] === 'number' && entry['hops'] > 0 ? { hops: Math.floor(entry['hops']) } : {}),
    });
  }
  const history = readRuns(raw['history']);
  const watch = readWatch(raw['watch']);
  return { sessions, ...(history.length ? { history } : {}), ...(Object.keys(watch).length ? { watch } : {}) };
}

export const sessionOf = (file: SessionsFile, contact: string): FlowSession | undefined => file.sessions.find((s) => s.contact === contact);

/** Replaces a person's session, or removes it when `session` is null. Sessions that expired are dropped on the way, and the file stays bounded. */
export function putSession(file: SessionsFile, contact: string, session: FlowSession | null, now: number): SessionsFile {
  const others = file.sessions.filter((s) => s.contact !== contact && !isExpired(s, now));
  return { ...file, sessions: (session ? [...others, session] : others).slice(-MAX_SESSIONS) };
}

/** How many people are in each flow right now (expired sessions do not count). */
export function countByFlow(file: SessionsFile, now: number): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const s of file.sessions) if (!isExpired(s, now)) counts[s.flowId] = (counts[s.flowId] ?? 0) + 1;
  return counts;
}

export type SeenRun = Omit<FlowRun, 'entries'> & { step?: string; entries: (RunEntry & { delivery?: string })[] };

/**
 * Runs as the customer's screen shows them: the step a run in progress waits at, and how each message it sent did. A run that is marked
 * running but has no live place (it had no news for a day) is shown as stopped.
 */
export function describeRuns(
  runs: readonly FlowRun[],
  known: { sessions: readonly Pick<FlowSession, 'contact' | 'flowId' | 'nodeId' | 'updatedAt'>[]; titles: ReadonlyMap<string, string>; status: ReadonlyMap<string, string>; now: number },
): SeenRun[] {
  return runs.map((run) => {
    const place = known.sessions.find((s) => s.contact === run.contact && s.flowId === run.flowId && !isExpired(s as FlowSession, known.now));
    const alive = known.sessions.some((s) => s.contact === run.contact && !isExpired(s as FlowSession, known.now));
    const running = run.status === 'running';
    const step = running && place ? known.titles.get(place.nodeId) : undefined;
    return {
      ...run,
      status: running && !alive ? 'stopped' : run.status,
      ...(step ? { step } : {}),
      entries: run.entries.map((entry) => {
        const delivery = entry.messageId === undefined ? undefined : known.status.get(entry.messageId);
        return delivery === undefined ? entry : { ...entry, delivery };
      }),
    };
  });
}
