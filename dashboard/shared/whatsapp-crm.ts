/** What the publisher's /api/whatsapp-crm answers (one client's contacts, templates, campaigns, sequences and flows), read strictly, so the page never shows something it did not understand. */

import { parseFlowGraph, type CrmFlowGraph } from './flow-graph.ts';

export type OptIn = 'yes' | 'no' | 'unknown';
export type TemplateStatus = 'draft' | 'pending' | 'approved' | 'rejected' | 'paused';

export interface CrmContact {
  id: string;
  phone: string;
  name: string | null;
  groups: string[];
  optIn: OptIn;
  /** When this person wrote STOP; only their own START undoes it. */
  stoppedAt: string | null;
  source: 'manual' | 'import' | 'inbound';
  createdAt: string;
}

export interface CrmTemplate {
  id: string;
  name: string;
  language: string;
  category: 'MARKETING' | 'UTILITY';
  body: string;
  footer: string | null;
  buttons: string[];
  status: TemplateStatus;
  rejectedReason: string | null;
  /** Why it cannot be sent from here (a template made in Meta's screens that needs something we cannot fill), or null. */
  unsendable: string | null;
}

export interface CrmCampaign {
  id: string;
  name: string;
  templateId: string;
  group: string | null;
  params: string[];
  createdAt: string;
  scheduledAt: string | null;
  status: 'draft' | 'sending' | 'done';
  /** Of the messages sent, how many Meta says arrived and how many were read. */
  /** Taken by Meta (so counted in `sent`) but later refused for delivery. */
  undelivered: number;
  delivered: number;
  read: number;
  sent: number;
  failed: number;
  skipped: number;
}

/** The most steps a sequence may have, as the service enforces it. */
export const MAX_SEQUENCE_STEPS = 7;

export interface CrmSequence {
  id: string;
  name: string;
  enabled: boolean;
  group: string;
  steps: { delayHours: number; templateId: string; params: string[] }[];
  /** How many contacts are waiting for a later step, and how many finished. */
  waiting: number;
  finished: number;
}

export interface CrmFlow {
  id: string;
  name: string;
  enabled: boolean;
  keywords: string[];
  reply: string;
  buttons: string[];
  addToGroup: string | null;
}

/** A reply that is not tied to a keyword: the welcome for someone new, or the answer when no flow matches. */
export interface CrmDefaultReply {
  enabled: boolean;
  reply: string;
  buttons: string[];
}

export interface CrmLink {
  id: string;
  name: string;
  code: string;
  phone: string;
  text: string;
  views: number;
  /** Messages that arrived carrying the code, and how many different people sent them. */
  messages: number;
  people: number;
}

export type ConnectionKind = 'googleSheets' | 'httpAuth';
export interface CrmConnection {
  id: string;
  kind: ConnectionKind;
  label: string;
  status: 'ok' | 'needsReconnect';
  /** Plain facts only: the Google account's email, or the name of a saved header. Never a secret. */
  meta: Record<string, string>;
  createdAt: string;
}

export interface CrmData {
  brand: string;
  /** Whether this client's number can send, and whether the business account id (needed for templates) is set. */
  setup: { send: boolean; waba: boolean };
  contacts: CrmContact[];
  groups: string[];
  templates: CrmTemplate[];
  campaigns: CrmCampaign[];
  sequences: CrmSequence[];
  flows: CrmFlow[];
  /** Visual flows, in the order they are tried. */
  flowGraphs: CrmFlowGraph[];
  links: CrmLink[];
  defaults: { welcome: CrmDefaultReply | null; fallback: CrmDefaultReply | null };
  /** Template messages sent today and the most this number may send in a day. */
  usage: { sentToday: number; cap: number };
  /** The accounts and saved headers flows may use, and whether this server has Google set up. */
  connections: CrmConnection[];
  connectors: { googleSheets: boolean };
  /** Where new messages are reported to another system, if set (the secret is never sent here). */
  eventsUrl: string | null;
}

const object = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(object) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const optional = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const isTime = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));

const defaultReply = (v: unknown): CrmDefaultReply | null => {
  const r = object(v);
  return str(r['reply']) ? { enabled: r['enabled'] === true, reply: str(r['reply']), buttons: strings(r['buttons']) } : null;
};

/** A part that cannot be read is left out so the rest still shows; only a wrong shape as a whole is refused. */
export function parseCrm(raw: unknown): CrmData {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('The WhatsApp answer is not an object');
  const body = raw as Record<string, unknown>;
  const crm = object(body['crm']);
  const stats = object(body['stats']);
  const leads = list(body['leads']);
  const setup = object(body['setup']);
  const stopped = object(crm['stopped']);
  const sequenceStates = list(crm['enrollments']);
  const sequences = list(crm['sequences']).flatMap((s): CrmSequence[] => {
    if (!str(s['id']) || !str(s['name'])) return [];
    const steps = list(s['steps']).flatMap((t) => (typeof t['delayHours'] === 'number' && str(t['templateId']) ? [{ delayHours: count(t['delayHours']), templateId: str(t['templateId']), params: strings(t['params']) }] : []));
    const mine = sequenceStates.filter((e) => e['sequenceId'] === s['id']);
    const finished = mine.filter((e) => count(e['step']) >= steps.length).length;
    return [{ id: str(s['id']), name: str(s['name']), enabled: s['enabled'] === true, group: str(s['group']), steps, waiting: mine.length - finished, finished }];
  });
  return {
    brand: str(body['brand']),
    setup: { send: setup['send'] === true, waba: setup['waba'] === true },
    contacts: list(crm['contacts']).flatMap((c): CrmContact[] =>
      /^\d{7,15}$/.test(str(c['phone'])) && str(c['id']) && isTime(c['createdAt'])
        ? [{ id: str(c['id']), phone: str(c['phone']), name: optional(c['name']), groups: strings(c['groups']), optIn: c['optIn'] === 'yes' || c['optIn'] === 'no' ? c['optIn'] : 'unknown', stoppedAt: isTime(stopped[str(c['phone'])]) ? (stopped[str(c['phone'])] as string) : null, source: c['source'] === 'import' || c['source'] === 'inbound' ? c['source'] : 'manual', createdAt: c['createdAt'] }]
        : [],
    ),
    groups: strings(crm['groups']),
    templates: list(crm['templates']).flatMap((t): CrmTemplate[] => {
      if (!str(t['id']) || !str(t['name']) || !str(t['body'])) return [];
      const status = (['draft', 'pending', 'approved', 'rejected', 'paused'] as const).find((x) => x === t['status']) ?? 'draft';
      return [{ id: str(t['id']), name: str(t['name']), language: str(t['language']) || 'en', category: t['category'] === 'UTILITY' ? 'UTILITY' : 'MARKETING', body: str(t['body']), footer: optional(t['footer']), buttons: strings(t['buttons']), status, rejectedReason: optional(t['rejectedReason']), unsendable: optional(t['unsendable']) }];
    }),
    campaigns: list(crm['campaigns']).flatMap((c): CrmCampaign[] =>
      str(c['id']) && str(c['name']) && isTime(c['createdAt'])
        ? [{ id: str(c['id']), name: str(c['name']), templateId: str(c['templateId']), group: optional(c['group']), params: strings(c['params']), createdAt: c['createdAt'], scheduledAt: isTime(c['scheduledAt']) ? c['scheduledAt'] : null, status: c['status'] === 'sending' || c['status'] === 'done' ? c['status'] : 'draft', delivered: count(object(stats[str(c['id'])])['delivered']), read: count(object(stats[str(c['id'])])['read']), undelivered: count(object(stats[str(c['id'])])['undelivered']), sent: count(c['sent']), failed: count(c['failed']), skipped: count(c['skipped']) }]
        : [],
    ),
    sequences,
    flows: list(crm['flows']).flatMap((f): CrmFlow[] => (str(f['id']) && str(f['name']) && str(f['reply']) ? [{ id: str(f['id']), name: str(f['name']), enabled: f['enabled'] === true, keywords: strings(f['keywords']), reply: str(f['reply']), buttons: strings(f['buttons']), addToGroup: optional(f['addToGroup']) }] : [])),
    flowGraphs: list(crm['flowGraphs']).flatMap((g) => parseFlowGraph(g, count(object(body['flowSessions'])[str(g['id'])])) ?? []).sort((a, b) => a.priority - b.priority),
    links: list(crm['links']).flatMap((l): CrmLink[] => {
      if (!str(l['id']) || !str(l['name']) || !str(l['code']) || !/^\d{7,15}$/.test(str(l['phone']))) return [];
      const lead = leads.find((x) => x['ref'] === l['code']);
      return [{ id: str(l['id']), name: str(l['name']), code: str(l['code']), phone: str(l['phone']), text: str(l['text']), views: count(l['views']), messages: count(lead?.['messages']), people: count(lead?.['people']) }];
    }),
    usage: { sentToday: count(object(body['usage'])['sentToday']), cap: count(object(body['usage'])['cap']) },
    defaults: { welcome: defaultReply(object(crm['defaults'])['welcome']), fallback: defaultReply(object(crm['defaults'])['fallback']) },
    connections: list(body['connections']).flatMap((c): CrmConnection[] => {
      const kind = c['kind'] === 'googleSheets' || c['kind'] === 'httpAuth' ? c['kind'] : null;
      if (!kind || !str(c['id']) || !str(c['label']) || !isTime(c['createdAt'])) return [];
      const meta: Record<string, string> = {};
      for (const [key, value] of Object.entries(object(c['meta']))) if (typeof value === 'string') meta[key] = value.slice(0, 200);
      return [{ id: str(c['id']), kind, label: str(c['label']), status: c['status'] === 'needsReconnect' ? 'needsReconnect' : 'ok', meta, createdAt: c['createdAt'] }];
    }),
    connectors: { googleSheets: object(body['connectors'])['googleSheets'] === true },
    eventsUrl: optional(object(body['events'])['url']),
  };
}
