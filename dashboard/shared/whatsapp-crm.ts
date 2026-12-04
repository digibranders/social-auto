/** What the publisher's /api/whatsapp-crm answers (one client's contacts, templates, campaigns, sequences and flows), read strictly, so the page never shows something it did not understand. */

export type OptIn = 'yes' | 'no' | 'unknown';
export type TemplateStatus = 'draft' | 'pending' | 'approved' | 'rejected' | 'paused';

export interface CrmContact {
  id: string;
  phone: string;
  name: string | null;
  groups: string[];
  optIn: OptIn;
  source: 'manual' | 'import' | 'inbound';
  createdAt: string;
}

export interface CrmTemplate {
  id: string;
  name: string;
  language: string;
  category: 'MARKETING' | 'UTILITY';
  body: string;
  status: TemplateStatus;
  rejectedReason: string | null;
}

export interface CrmCampaign {
  id: string;
  name: string;
  templateId: string;
  group: string | null;
  params: string[];
  createdAt: string;
  status: 'draft' | 'sending' | 'done';
  sent: number;
  failed: number;
  skipped: number;
}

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
  addToGroup: string | null;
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
}

const object = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(object) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const optional = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const isTime = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));

/** A part that cannot be read is left out so the rest still shows; only a wrong shape as a whole is refused. */
export function parseCrm(raw: unknown): CrmData {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('The WhatsApp answer is not an object');
  const body = raw as Record<string, unknown>;
  const crm = object(body['crm']);
  const setup = object(body['setup']);
  const sequenceStates = list(crm['enrollments']);
  const sequences = list(crm['sequences']).flatMap((s): CrmSequence[] => {
    if (!str(s['id']) || !str(s['name']) || !str(s['group'])) return [];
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
        ? [{ id: str(c['id']), phone: str(c['phone']), name: optional(c['name']), groups: strings(c['groups']), optIn: c['optIn'] === 'yes' || c['optIn'] === 'no' ? c['optIn'] : 'unknown', source: c['source'] === 'import' || c['source'] === 'inbound' ? c['source'] : 'manual', createdAt: c['createdAt'] }]
        : [],
    ),
    groups: strings(crm['groups']),
    templates: list(crm['templates']).flatMap((t): CrmTemplate[] => {
      if (!str(t['id']) || !str(t['name']) || !str(t['body'])) return [];
      const status = (['draft', 'pending', 'approved', 'rejected', 'paused'] as const).find((x) => x === t['status']) ?? 'draft';
      return [{ id: str(t['id']), name: str(t['name']), language: str(t['language']) || 'en', category: t['category'] === 'UTILITY' ? 'UTILITY' : 'MARKETING', body: str(t['body']), status, rejectedReason: optional(t['rejectedReason']) }];
    }),
    campaigns: list(crm['campaigns']).flatMap((c): CrmCampaign[] =>
      str(c['id']) && str(c['name']) && isTime(c['createdAt'])
        ? [{ id: str(c['id']), name: str(c['name']), templateId: str(c['templateId']), group: optional(c['group']), params: strings(c['params']), createdAt: c['createdAt'], status: c['status'] === 'sending' || c['status'] === 'done' ? c['status'] : 'draft', sent: count(c['sent']), failed: count(c['failed']), skipped: count(c['skipped']) }]
        : [],
    ),
    sequences,
    flows: list(crm['flows']).flatMap((f): CrmFlow[] => (str(f['id']) && str(f['name']) && str(f['reply']) ? [{ id: str(f['id']), name: str(f['name']), enabled: f['enabled'] === true, keywords: strings(f['keywords']), reply: str(f['reply']), addToGroup: optional(f['addToGroup']) }] : [])),
  };
}
