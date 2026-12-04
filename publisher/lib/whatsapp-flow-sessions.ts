/**
 * Where each person is in a visual flow, kept per client in its own file (whatsapp-flow-sessions-<client>.json) apart from the customer
 * book, so a run that moves along never competes with a contact import for the same file. One person has at most one session.
 */
import { isExpired, type FlowSession } from './whatsapp-flows.js';

export const MAX_SESSIONS = 5000;

export interface SessionsFile {
  sessions: FlowSession[];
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
    const waitingFor = entry['waitingFor'] === 'timer' ? 'timer' : 'reply';
    const vars: Record<string, string> = {};
    if (isRecord(entry['vars'])) for (const [k, v] of Object.entries(entry['vars'])) if (typeof v === 'string') vars[k] = v.slice(0, 1024);
    seen.add(entry['contact']);
    sessions.push({
      contact: entry['contact'],
      flowId: entry['flowId'],
      nodeId: entry['nodeId'],
      vars,
      waitingFor,
      ...(waitingFor === 'timer' && isTime(entry['resumeAt']) ? { resumeAt: entry['resumeAt'] } : {}),
      startedAt: entry['startedAt'],
      updatedAt: entry['updatedAt'],
      retries: typeof entry['retries'] === 'number' && entry['retries'] >= 0 ? Math.floor(entry['retries']) : 0,
    });
  }
  return { sessions };
}

export const sessionOf = (file: SessionsFile, contact: string): FlowSession | undefined => file.sessions.find((s) => s.contact === contact);

/** Replaces a person's session, or removes it when `session` is null. Sessions that expired are dropped on the way, and the file stays bounded. */
export function putSession(file: SessionsFile, contact: string, session: FlowSession | null, now: number): SessionsFile {
  const others = file.sessions.filter((s) => s.contact !== contact && !isExpired(s, now));
  return { sessions: (session ? [...others, session] : others).slice(-MAX_SESSIONS) };
}

/** How many people are in each flow right now (expired sessions do not count). */
export function countByFlow(file: SessionsFile, now: number): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const s of file.sessions) if (!isExpired(s, now)) counts[s.flowId] = (counts[s.flowId] ?? 0) + 1;
  return counts;
}
