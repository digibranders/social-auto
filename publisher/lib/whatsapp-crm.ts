/**
 * One client's WhatsApp customer book and automation, kept in one document per client (whatsapp-crm-<client>.json): contacts and the groups
 * they are in, message templates, campaigns (a template sent to a group), sequences (timed follow-ups) and flows (keyword auto-replies).
 *
 * Everything here is pure: it reads and changes the document and sends nothing. Sending is done by the callers (api/whatsapp-crm.ts,
 * lib/whatsapp-automation.ts) through lib/whatsapp.ts. A marketing message may go only to a contact who agreed to receive it, so every
 * contact carries an opt-in state and a campaign skips anyone whose state is not "yes". A person who writes STOP is also listed in
 * `stopped`, apart from the contacts, so that editing, importing or deleting a contact never undoes it: only their own START does.
 */
import { randomUUID } from 'node:crypto';
import { parseFlowGraphs, type FlowGraph } from './whatsapp-flow-model.js';
import { isSendableNumber } from './whatsapp.js';

export const MAX_CONTACTS = 10_000;
export const MAX_GROUPS = 50;
export const MAX_TEMPLATES = 100;
export const MAX_CAMPAIGNS = 200;
export const MAX_SEQUENCES = 30;
export const MAX_FLOWS = 50;
export const MAX_LINKS = 50;
export const MAX_RESULTS = 500;
/** The most a campaign sends in one request; a bigger group is sent in several rounds. */
export const CAMPAIGN_BATCH = 100;

export type OptIn = 'yes' | 'no' | 'unknown';
export type TemplateCategory = 'MARKETING' | 'UTILITY';
export type TemplateStatus = 'draft' | 'pending' | 'approved' | 'rejected' | 'paused';

export interface Contact {
  id: string;
  /** Digits only with the country code. */
  phone: string;
  name?: string;
  groups: string[];
  optIn: OptIn;
  source: 'manual' | 'import' | 'inbound';
  createdAt: string;
}

export interface Template {
  id: string;
  /** Lower-case letters, digits and underscores: how Meta names it. */
  name: string;
  language: string;
  category: TemplateCategory;
  /** The text; {{1}}, {{2}} are filled in when it is sent. */
  body: string;
  /** An example for each {{n}}, which Meta requires to review the template. */
  examples: string[];
  /** A small line of grey text under the message (at most 60 characters). */
  footer?: string;
  /** Up to three quick-reply buttons under the message (at most 25 characters each). */
  buttons?: string[];
  status: TemplateStatus;
  rejectedReason?: string;
  /** Set on a template brought in from Meta that we cannot send, with why. */
  unsendable?: string;
  createdAt: string;
}

export interface CampaignResult {
  phone: string;
  messageId?: string;
  error?: string;
}

export interface Campaign {
  id: string;
  name: string;
  templateId: string;
  /** The group it goes to; null means every contact who agreed. */
  group: string | null;
  /** What fills {{1}}, {{2}}…; the text "{name}" becomes the contact's name. */
  params: string[];
  createdAt: string;
  /** When to send it (ISO); the timer sends it at or after this time. Missing means it waits for "Send now". */
  scheduledAt?: string;
  status: 'draft' | 'sending' | 'done';
  sent: number;
  failed: number;
  skipped: number;
  results: CampaignResult[];
}

export interface SequenceStep {
  /** Hours after the previous step (or after joining, for the first). */
  delayHours: number;
  templateId: string;
  params: string[];
}

export interface Sequence {
  id: string;
  name: string;
  enabled: boolean;
  /** Contacts who join this group start the sequence. */
  group: string;
  steps: SequenceStep[];
}

export interface Enrollment {
  contactId: string;
  sequenceId: string;
  /** The step to send next. */
  step: number;
  nextAt: string;
}

export interface Flow {
  id: string;
  name: string;
  enabled: boolean;
  /** A message containing any of these words starts it (not case sensitive). */
  keywords: string[];
  reply: string;
  /** Up to three buttons under the reply. A person who taps one writes its words, which can start another flow. */
  buttons?: string[];
  /** The group the sender is added to, if any. */
  addToGroup?: string;
}

/** A link that counts who opens it and then opens WhatsApp with a message already written, carrying a campaign code. */
export interface TrackedLink {
  id: string;
  name: string;
  /** The code that rides in the message (shown as ref:CODE); messages carrying it are counted as leads. */
  code: string;
  /** The business number the link opens a chat with, digits only. */
  phone: string;
  /** The words that are pre-written, before the code. */
  text: string;
  views: number;
  createdAt: string;
}

/** Where we tell another system about new messages, if the client wants it. The secret is kept encrypted. */
export interface EventsTarget {
  url: string;
  secret: string;
}

/** A reply that is not tied to a keyword: the welcome for someone writing for the first time, or the answer when no flow matches. */
export interface DefaultReply {
  enabled: boolean;
  reply: string;
  buttons?: string[];
}

export type DefaultKind = 'welcome' | 'fallback';

export interface Defaults {
  welcome?: DefaultReply;
  fallback?: DefaultReply;
  /** When each person last got the no-match reply (phone to ISO time), so one chatty person is not answered over and over. */
  fallbackAt?: Record<string, string>;
}

/** How many template messages (campaigns and sequences) a client's number may send in one day, counted from midnight UTC. */
export interface Usage {
  /** The day, as YYYY-MM-DD in UTC. */
  day: string;
  sent: number;
}

/** A new WhatsApp number may message only a few hundred people a day until Meta raises its limit, so this is the start. Set WHATSAPP_DAILY_CAP to change it. */
export const DEFAULT_DAILY_CAP = 250;

/** A person gets the no-match reply at most once in this long. */
export const FALLBACK_COOLDOWN_MS = 24 * 3_600_000;

export interface CrmFile {
  contacts: Contact[];
  groups: string[];
  templates: Template[];
  campaigns: Campaign[];
  sequences: Sequence[];
  enrollments: Enrollment[];
  flows: Flow[];
  /** Visual flows drawn in the dashboard (lib/whatsapp-flow-model.ts). */
  flowGraphs?: FlowGraph[];
  links: TrackedLink[];
  defaults?: Defaults;
  usage?: Usage;
  events?: EventsTarget;
  /** The daily limit Meta gives this number, from the last time we asked. */
  metaLimit?: number;
  /** People who wrote STOP (phone to ISO time). Their contact is never marked as agreed while they are listed. */
  stopped?: Record<string, string>;
}

export const EMPTY_CRM: CrmFile = { contacts: [], groups: [], templates: [], campaigns: [], sequences: [], enrollments: [], flows: [], links: [] };

export class CrmError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'CrmError';
    this.status = status;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

/* ───────────────────────── reading ───────────────────────── */

function listOf<T>(raw: Record<string, unknown>, key: string, read: (entry: Record<string, unknown>, where: string) => T): T[] {
  const value = raw[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`whatsapp-crm.json: "${key}" must be an array`);
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`whatsapp-crm.json: ${key}[${index}] must be an object`);
    return read(entry, `${key}[${index}]`);
  });
}

const need = (value: unknown, where: string, what: string): string => {
  const found = text(value);
  if (!found) throw new Error(`whatsapp-crm.json: ${where}.${what} is missing`);
  return found;
};
const when = (value: unknown, where: string, what: string): string => {
  if (!isTime(value)) throw new Error(`whatsapp-crm.json: ${where}.${what} is not a date`);
  return value;
};

export function parseCrmFile(raw: unknown): CrmFile {
  if (!isRecord(raw)) throw new Error('whatsapp-crm.json must be an object');
  return {
    contacts: listOf(raw, 'contacts', (e, w): Contact => {
      const phone = need(e['phone'], w, 'phone');
      if (!isSendableNumber(phone)) throw new Error(`whatsapp-crm.json: ${w}.phone is not a number`);
      const optIn = e['optIn'] === 'yes' || e['optIn'] === 'no' ? e['optIn'] : 'unknown';
      const source = e['source'] === 'import' || e['source'] === 'inbound' ? e['source'] : 'manual';
      const name = text(e['name']);
      return { id: need(e['id'], w, 'id'), phone, ...(name ? { name } : {}), groups: strings(e['groups']), optIn, source, createdAt: when(e['createdAt'], w, 'createdAt') };
    }),
    groups: strings(raw['groups']),
    templates: listOf(raw, 'templates', (e, w): Template => {
      const category = e['category'] === 'UTILITY' ? 'UTILITY' : 'MARKETING';
      const status = (['draft', 'pending', 'approved', 'rejected', 'paused'] as const).find((s) => s === e['status']) ?? 'draft';
      const reason = text(e['rejectedReason']);
      const footer = text(e['footer']);
      const buttons = strings(e['buttons']);
      const unsendable = text(e['unsendable']);
      return { id: need(e['id'], w, 'id'), name: need(e['name'], w, 'name'), language: need(e['language'], w, 'language'), category, body: need(e['body'], w, 'body'), examples: strings(e['examples']), ...(footer ? { footer } : {}), ...(buttons.length ? { buttons } : {}), status, ...(reason ? { rejectedReason: reason } : {}), ...(unsendable ? { unsendable } : {}), createdAt: when(e['createdAt'], w, 'createdAt') };
    }),
    campaigns: listOf(raw, 'campaigns', (e, w): Campaign => {
      const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
      const results = Array.isArray(e['results'])
        ? e['results'].flatMap((r): CampaignResult[] => (isRecord(r) && typeof r['phone'] === 'string' ? [{ phone: r['phone'], ...(text(r['messageId']) ? { messageId: text(r['messageId']) as string } : {}), ...(text(r['error']) ? { error: text(r['error']) as string } : {}) }] : []))
        : [];
      return { id: need(e['id'], w, 'id'), name: need(e['name'], w, 'name'), templateId: need(e['templateId'], w, 'templateId'), group: text(e['group']), params: strings(e['params']), createdAt: when(e['createdAt'], w, 'createdAt'), ...(isTime(e['scheduledAt']) ? { scheduledAt: e['scheduledAt'] } : {}), status: e['status'] === 'sending' || e['status'] === 'done' ? e['status'] : 'draft', sent: num(e['sent']), failed: num(e['failed']), skipped: num(e['skipped']), results };
    }),
    sequences: listOf(raw, 'sequences', (e, w): Sequence => ({
      id: need(e['id'], w, 'id'),
      name: need(e['name'], w, 'name'),
      enabled: e['enabled'] === true,
      group: need(e['group'], w, 'group'),
      steps: (Array.isArray(e['steps']) ? e['steps'] : []).flatMap((s): SequenceStep[] =>
        isRecord(s) && typeof s['delayHours'] === 'number' && s['delayHours'] >= 0 && text(s['templateId']) ? [{ delayHours: s['delayHours'], templateId: text(s['templateId']) as string, params: strings(s['params']) }] : [],
      ),
    })),
    enrollments: listOf(raw, 'enrollments', (e, w): Enrollment => ({ contactId: need(e['contactId'], w, 'contactId'), sequenceId: need(e['sequenceId'], w, 'sequenceId'), step: typeof e['step'] === 'number' && e['step'] >= 0 ? e['step'] : 0, nextAt: when(e['nextAt'], w, 'nextAt') })),
    flows: listOf(raw, 'flows', (e, w): Flow => {
      const group = text(e['addToGroup']);
      const buttons = strings(e['buttons']);
      return { id: need(e['id'], w, 'id'), name: need(e['name'], w, 'name'), enabled: e['enabled'] === true, keywords: strings(e['keywords']), reply: need(e['reply'], w, 'reply'), ...(buttons.length ? { buttons } : {}), ...(group ? { addToGroup: group } : {}) };
    }),
    links: listOf(raw, 'links', (e, w): TrackedLink => {
      const phone = need(e['phone'], w, 'phone');
      if (!isSendableNumber(phone)) throw new Error(`whatsapp-crm.json: ${w}.phone is not a number`);
      return { id: need(e['id'], w, 'id'), name: need(e['name'], w, 'name'), code: need(e['code'], w, 'code'), phone, text: text(e['text']) ?? '', views: typeof e['views'] === 'number' && e['views'] >= 0 ? e['views'] : 0, createdAt: when(e['createdAt'], w, 'createdAt') };
    }),
    ...(raw['flowGraphs'] === undefined ? {} : { flowGraphs: parseFlowGraphs(raw['flowGraphs']) }),
    ...parseDefaults(raw['defaults']),
    ...parseStopped(raw['stopped']),
    ...(isRecord(raw['usage']) && typeof raw['usage']['day'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw['usage']['day']) && typeof raw['usage']['sent'] === 'number' && raw['usage']['sent'] >= 0 ? { usage: { day: raw['usage']['day'], sent: Math.floor(raw['usage']['sent']) } } : {}),
    ...(typeof raw['metaLimit'] === 'number' && Number.isInteger(raw['metaLimit']) && raw['metaLimit'] > 0 ? { metaLimit: raw['metaLimit'] } : {}),
    ...(isRecord(raw['events']) && text(raw['events']['url']) && text(raw['events']['secret']) ? { events: { url: text(raw['events']['url']) as string, secret: text(raw['events']['secret']) as string } } : {}),
  };
}

function parseStopped(raw: unknown): { stopped?: Record<string, string> } {
  if (!isRecord(raw)) return {};
  const kept = Object.entries(raw).flatMap(([phone, at]): [string, string][] => (isSendableNumber(phone) && isTime(at) ? [[phone, at]] : []));
  return kept.length ? { stopped: Object.fromEntries(kept) } : {};
}

function parseDefaults(raw: unknown): { defaults?: Defaults } {
  if (!isRecord(raw)) return {};
  const one = (value: unknown, where: string): DefaultReply | undefined => {
    if (value === undefined) return undefined;
    if (!isRecord(value) || !text(value['reply'])) throw new Error(`whatsapp-crm.json: defaults.${where} is not valid`);
    const buttons = strings(value['buttons']);
    return { enabled: value['enabled'] === true, reply: text(value['reply']) as string, ...(buttons.length ? { buttons } : {}) };
  };
  const welcome = one(raw['welcome'], 'welcome');
  const fallback = one(raw['fallback'], 'fallback');
  const seen = isRecord(raw['fallbackAt']) ? Object.fromEntries(Object.entries(raw['fallbackAt']).flatMap(([phone, at]): [string, string][] => (isTime(at) ? [[phone, at]] : []))) : {};
  if (!welcome && !fallback) return {};
  return { defaults: { ...(welcome ? { welcome } : {}), ...(fallback ? { fallback } : {}), ...(Object.keys(seen).length ? { fallbackAt: seen } : {}) } };
}

/* ───────────────────────── contacts and groups ───────────────────────── */

const GROUP_NAME = /^[\p{L}\p{N} _-]{1,40}$/u;
const cleanGroup = (value: unknown): string => {
  const name = text(value);
  if (!name || !GROUP_NAME.test(name)) throw new CrmError('A group name is 1 to 40 letters, numbers, spaces, dashes or underscores.');
  return name;
};

/** Phone numbers are typed many ways ("+91 98000-00001"); only the digits are kept. */
export const digitsOf = (value: unknown): string => (typeof value === 'string' ? value.replace(/[^\d]/g, '') : '');

const withGroups = (crm: CrmFile, names: string[]): string[] => {
  const all = [...new Set([...crm.groups, ...names])];
  if (all.length > MAX_GROUPS) throw new CrmError(`At most ${MAX_GROUPS} groups.`, 409);
  return all;
};

export interface ContactInput {
  phone: unknown;
  name?: unknown;
  groups?: unknown;
  optIn?: unknown;
}

export function addContact(crm: CrmFile, input: ContactInput, now: number, source: Contact['source'] = 'manual'): CrmFile {
  const phone = digitsOf(input.phone);
  if (!isSendableNumber(phone)) throw new CrmError('The number must include the country code, such as 919800000001.');
  const name = text(input.name)?.slice(0, 80);
  const groups = strings(input.groups).map(cleanGroup);
  const stopped = hasStopped(crm, phone);
  const optIn: OptIn = stopped ? 'no' : input.optIn === 'yes' || input.optIn === 'no' ? input.optIn : 'unknown';
  const existing = crm.contacts.find((c) => c.phone === phone);
  if (existing) {
    const merged: Contact = { ...existing, ...(name && !existing.name ? { name } : {}), groups: [...new Set([...existing.groups, ...groups])], optIn: input.optIn === undefined && !stopped ? existing.optIn : optIn };
    return { ...crm, groups: withGroups(crm, groups), contacts: crm.contacts.map((c) => (c.id === existing.id ? merged : c)) };
  }
  if (crm.contacts.length >= MAX_CONTACTS) throw new CrmError(`At most ${MAX_CONTACTS} contacts.`, 409);
  const contact: Contact = { id: randomUUID(), phone, ...(name ? { name } : {}), groups: [...new Set(groups)], optIn, source, createdAt: new Date(now).toISOString() };
  return { ...crm, groups: withGroups(crm, groups), contacts: [...crm.contacts, contact] };
}

export interface ImportResult {
  crm: CrmFile;
  added: number;
  skipped: number;
}

/** Imports lines of "phone, name" (a header line, commas, semicolons or tabs are fine). Lines that are not numbers are skipped. */
export function importContacts(crm: CrmFile, raw: unknown, group: unknown, optIn: unknown, now: number): ImportResult {
  const body = typeof raw === 'string' ? raw : '';
  if (!body.trim()) throw new CrmError('Paste some contacts first: one per line, the number then the name.');
  const groupName = group === undefined || group === null || group === '' ? null : cleanGroup(group);
  let next = crm;
  let added = 0;
  let skipped = 0;
  for (const line of body.split(/\r?\n/).slice(0, MAX_CONTACTS)) {
    if (!line.trim()) continue;
    const [first = '', ...rest] = line.split(/[,;\t]/);
    const phone = digitsOf(first);
    if (!isSendableNumber(phone)) {
      skipped++;
      continue;
    }
    const known = next.contacts.some((c) => c.phone === phone);
    try {
      next = addContact(next, { phone, name: rest.join(' ').trim(), groups: groupName ? [groupName] : [], optIn }, now, 'import');
      if (!known) added++;
    } catch (error) {
      if (error instanceof CrmError && error.status === 409) break;
      throw error;
    }
  }
  return { crm: next, added, skipped };
}

const contactIndex = (crm: CrmFile, id: unknown): number => {
  const index = typeof id === 'string' ? crm.contacts.findIndex((c) => c.id === id) : -1;
  if (index < 0) throw new CrmError('That contact does not exist.', 404);
  return index;
};

export function setContact(crm: CrmFile, id: unknown, change: { optIn?: unknown; groups?: unknown; name?: unknown }): CrmFile {
  const index = contactIndex(crm, id);
  const current = crm.contacts[index] as Contact;
  const groups = change.groups === undefined ? current.groups : strings(change.groups).map(cleanGroup);
  const asked: OptIn = change.optIn === 'yes' || change.optIn === 'no' || change.optIn === 'unknown' ? change.optIn : current.optIn;
  const stopped = hasStopped(crm, current.phone);
  if (stopped && change.optIn !== undefined && asked !== 'no') throw new CrmError('This person sent STOP. Only they can undo it, by sending START.', 409);
  const optIn: OptIn = stopped ? 'no' : asked;
  const name = change.name === undefined ? current.name : (text(change.name)?.slice(0, 80) ?? undefined);
  const { name: _old, ...rest } = current;
  const updated: Contact = { ...rest, ...(name ? { name } : {}), groups: [...new Set(groups)], optIn };
  return { ...crm, groups: withGroups(crm, groups), contacts: crm.contacts.map((c, i) => (i === index ? updated : c)) };
}

/* ───────────────────────── STOP and START ───────────────────────── */

export type OptWord = 'stop' | 'start';

/** "stop promotions" is the words of Meta's own opt-out button on marketing messages. */
const STOP_WORDS: ReadonlySet<string> = new Set(['stop', 'unsubscribe', 'stop promotions']);

/**
 * Whether a message asks to stop or restart marketing. Only the whole message counts, typed or tapped on a template's button; a button the
 * team drew in its own flow ("interactive") keeps the meaning the team gave it.
 */
export function optWordOf(message: string, type: string): OptWord | null {
  if (type !== 'text' && type !== 'button') return null;
  const words = message.trim().toLowerCase().replace(/[.!]+$/, '').trim();
  if (STOP_WORDS.has(words)) return 'stop';
  return words === 'start' ? 'start' : null;
}

export const hasStopped = (crm: CrmFile, phone: string): boolean => Object.hasOwn(crm.stopped ?? {}, phone);

/** Opts a person out: listed as stopped, their contact no longer agreed, and the sequences they were in are finished, not paused. */
export function stopContact(crm: CrmFile, phone: string, now: number): CrmFile {
  const ids = new Set(crm.contacts.filter((c) => c.phone === phone).map((c) => c.id));
  const stepsOf = (id: string): number => crm.sequences.find((s) => s.id === id)?.steps.length ?? 0;
  return {
    ...crm,
    stopped: { ...crm.stopped, [phone]: crm.stopped?.[phone] ?? new Date(now).toISOString() },
    contacts: crm.contacts.map((c) => (ids.has(c.id) ? { ...c, optIn: 'no' } : c)),
    enrollments: crm.enrollments.map((e) => (ids.has(e.contactId) ? { ...e, step: Math.max(e.step, stepsOf(e.sequenceId)) } : e)),
  };
}

/** Brings back a person who had stopped: they asked for the messages again, so their contact is agreed. */
export function startContact(crm: CrmFile, phone: string): CrmFile {
  const { [phone]: _gone, ...stopped } = crm.stopped ?? {};
  return { ...crm, stopped, contacts: crm.contacts.map((c) => (c.phone === phone ? { ...c, optIn: 'yes' } : c)) };
}

export function deleteContact(crm: CrmFile, id: unknown): CrmFile {
  const index = contactIndex(crm, id);
  const gone = (crm.contacts[index] as Contact).id;
  return { ...crm, contacts: crm.contacts.filter((c) => c.id !== gone), enrollments: crm.enrollments.filter((e) => e.contactId !== gone) };
}

export function addGroup(crm: CrmFile, name: unknown): CrmFile {
  return { ...crm, groups: withGroups(crm, [cleanGroup(name)]) };
}

export function deleteGroup(crm: CrmFile, name: unknown): CrmFile {
  const group = cleanGroup(name);
  if (!crm.groups.includes(group)) throw new CrmError('That group does not exist.', 404);
  if (crm.sequences.some((s) => s.group === group)) throw new CrmError('A sequence uses that group. Delete or change the sequence first.', 409);
  return { ...crm, groups: crm.groups.filter((g) => g !== group), contacts: crm.contacts.map((c) => ({ ...c, groups: c.groups.filter((g) => g !== group) })) };
}

/* ───────────────────────── templates ───────────────────────── */

const TEMPLATE_NAME = /^[a-z0-9_]{1,60}$/;
const LANGUAGE = /^[a-z]{2}(_[A-Z]{2})?$/;
const MAX_TEMPLATE_BODY = 1024;

/** How many {{n}} the text has; Meta needs them numbered 1, 2, 3 in order, so anything else is refused. */
export function placeholderCount(body: string): number {
  const found = [...body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
  const distinct = [...new Set(found)].sort((a, b) => a - b);
  if (distinct.some((n, i) => n !== i + 1)) throw new CrmError('Number the variables {{1}}, {{2}}, {{3}} in order, without gaps.');
  return distinct.length;
}

/** Quick-reply buttons: up to three, each short, none repeated. */
export function cleanButtons(value: unknown, max: number): string[] {
  const list = (Array.isArray(value) ? strings(value) : typeof value === 'string' ? value.split(/[,\n]/) : []).map((b) => b.trim()).filter(Boolean);
  if (list.length > 3) throw new CrmError('At most three buttons.');
  if (list.some((b) => b.length > max)) throw new CrmError(`A button can be at most ${max} characters.`);
  if (new Set(list.map((b) => b.toLowerCase())).size !== list.length) throw new CrmError('Two buttons have the same words.');
  return list;
}

export function createTemplate(crm: CrmFile, input: { name: unknown; language?: unknown; category?: unknown; body: unknown; examples?: unknown; footer?: unknown; buttons?: unknown }, now: number): { crm: CrmFile; template: Template } {
  const name = text(input.name);
  if (!name || !TEMPLATE_NAME.test(name)) throw new CrmError('A template name is lower-case letters, numbers and underscores only, such as spring_offer.');
  const language = text(input.language) ?? 'en';
  if (!LANGUAGE.test(language)) throw new CrmError('The language is a code such as en or en_US.');
  const body = text(input.body);
  if (!body) throw new CrmError('Write the message text.');
  if (body.length > MAX_TEMPLATE_BODY) throw new CrmError(`The text can be at most ${MAX_TEMPLATE_BODY} characters.`);
  const count = placeholderCount(body);
  const examples = strings(input.examples).map((e) => e.trim());
  if (examples.length < count || examples.slice(0, count).some((e) => !e)) throw new CrmError(`Give an example for each of the ${count} variables: Meta reviews templates with them.`);
  if (crm.templates.some((t) => t.name === name && t.language === language)) throw new CrmError('A template with that name and language already exists.', 409);
  if (crm.templates.length >= MAX_TEMPLATES) throw new CrmError(`At most ${MAX_TEMPLATES} templates.`, 409);
  const footer = text(input.footer);
  if (footer && footer.length > 60) throw new CrmError('The footer can be at most 60 characters.');
  const buttons = cleanButtons(input.buttons, 25);
  const template: Template = { id: randomUUID(), name, language, category: input.category === 'UTILITY' ? 'UTILITY' : 'MARKETING', body, examples: examples.slice(0, count), ...(footer ? { footer } : {}), ...(buttons.length ? { buttons } : {}), status: 'draft', createdAt: new Date(now).toISOString() };
  return { crm: { ...crm, templates: [...crm.templates, template] }, template };
}

export function templateById(crm: CrmFile, id: unknown): Template {
  const found = typeof id === 'string' ? crm.templates.find((t) => t.id === id) : undefined;
  if (!found) throw new CrmError('That template does not exist.', 404);
  return found;
}

export function setTemplateStatus(crm: CrmFile, id: string, status: TemplateStatus, reason?: string): CrmFile {
  return {
    ...crm,
    templates: crm.templates.map((t) => {
      if (t.id !== id) return t;
      const { rejectedReason: _r, ...rest } = t;
      return { ...rest, status, ...(reason ? { rejectedReason: reason } : {}) };
    }),
  };
}

export function deleteTemplate(crm: CrmFile, id: unknown): CrmFile {
  const template = templateById(crm, id);
  if (crm.campaigns.some((c) => c.templateId === template.id && c.status !== 'done')) throw new CrmError('A campaign that is not finished uses this template.', 409);
  if (crm.sequences.some((s) => s.steps.some((st) => st.templateId === template.id))) throw new CrmError('A sequence uses this template. Change the sequence first.', 409);
  return { ...crm, templates: crm.templates.filter((t) => t.id !== template.id) };
}

/** What Meta says about each template, by name and language, applied to the ones we hold. */
export interface MetaTemplateStatus {
  name: string;
  language: string;
  status: string;
  rejectedReason?: string;
  category?: string;
}

const statusOfMeta = (status: string): TemplateStatus => (status === 'APPROVED' ? 'approved' : status === 'REJECTED' ? 'rejected' : status === 'PAUSED' || status === 'DISABLED' ? 'paused' : 'pending');
/** Meta can move a template to another category after it was made, which changes what it costs and how it is delivered. */
const categoryOfMeta = (category: string | undefined): TemplateCategory | null => (category === 'MARKETING' || category === 'UTILITY' ? category : null);

export function applyMetaStatuses(crm: CrmFile, statuses: MetaTemplateStatus[]): { crm: CrmFile; changed: number } {
  let changed = 0;
  const templates = crm.templates.map((t) => {
    if (t.status === 'draft') return t;
    const seen = statuses.find((s) => s.name === t.name && s.language === t.language);
    if (!seen) return t;
    const status = statusOfMeta(seen.status);
    const reason = status === 'rejected' && seen.rejectedReason && seen.rejectedReason !== 'NONE' ? seen.rejectedReason : undefined;
    const category = categoryOfMeta(seen.category) ?? t.category;
    if (status === t.status && reason === t.rejectedReason && category === t.category) return t;
    changed++;
    const { rejectedReason: _r, ...rest } = t;
    return { ...rest, category, status, ...(reason ? { rejectedReason: reason } : {}) };
  });
  return { crm: { ...crm, templates }, changed };
}

/** A template as Meta lists it, with its words. */
export interface MetaTemplateCopy extends MetaTemplateStatus {
  body?: string;
  examples?: string[];
  footer?: string;
  buttons?: string[];
  unsendable?: string;
}

/** Adds the templates that exist on Meta and not here (made in Meta's own screens). Sign-in code templates are left out. */
export function importMetaTemplates(crm: CrmFile, found: MetaTemplateCopy[], now: number): { crm: CrmFile; added: number } {
  const have = new Set(crm.templates.map((t) => `${t.name}\n${t.language}`));
  const fresh = found.flatMap((m): Template[] => {
    const category = categoryOfMeta(m.category);
    const key = `${m.name}\n${m.language}`;
    if (!category || !m.body || have.has(key)) return [];
    have.add(key);
    const status = statusOfMeta(m.status);
    return [{ id: randomUUID(), name: m.name, language: m.language, category, body: m.body, examples: m.examples ?? [], ...(m.footer ? { footer: m.footer } : {}), ...(m.buttons?.length ? { buttons: m.buttons } : {}), status, ...(m.unsendable ? { unsendable: m.unsendable } : {}), createdAt: new Date(now).toISOString() }];
  });
  const added = fresh.slice(0, Math.max(0, MAX_TEMPLATES - crm.templates.length));
  return { crm: added.length ? { ...crm, templates: [...crm.templates, ...added] } : crm, added: added.length };
}

/** The values for a template's variables: "{name}" becomes the contact's name (or "there"), and missing ones are an error rather than a blank. */
export function fillParams(template: Template, params: readonly string[], contact: Contact): string[] {
  const count = placeholderCount(template.body);
  const filled = params.slice(0, count).map((p) => p.replace(/\{name\}/g, contact.name?.split(/\s+/)[0] ?? 'there').trim());
  if (filled.length < count || filled.some((p) => !p)) throw new CrmError(`The template has ${count} variable(s); give a value for each.`);
  return filled;
}

/* ───────────────────────── campaigns ───────────────────────── */

export function createCampaign(crm: CrmFile, input: { name: unknown; templateId: unknown; group?: unknown; params?: unknown; scheduledAt?: unknown }, now: number): { crm: CrmFile; campaign: Campaign } {
  const name = text(input.name)?.slice(0, 80);
  if (!name) throw new CrmError('Give the campaign a name.');
  const template = templateById(crm, input.templateId);
  if (template.status !== 'approved') throw new CrmError('Only a template Meta has approved can be sent. Submit it and wait for the approval.', 409);
  if (template.unsendable) throw new CrmError(`That template cannot be sent from here. ${template.unsendable}`, 409);
  const group = input.group === undefined || input.group === null || input.group === '' ? null : cleanGroup(input.group);
  if (group !== null && !crm.groups.includes(group)) throw new CrmError('That group does not exist.', 404);
  const params = strings(input.params);
  const probe: Contact = { id: 'probe', phone: '10000000000', groups: [], optIn: 'yes', source: 'manual', createdAt: new Date(now).toISOString() };
  fillParams(template, params, probe);
  let scheduledAt: string | undefined;
  if (input.scheduledAt !== undefined && input.scheduledAt !== null && input.scheduledAt !== '') {
    const at = typeof input.scheduledAt === 'string' ? Date.parse(input.scheduledAt) : NaN;
    if (Number.isNaN(at)) throw new CrmError('That date and time is not valid.');
    if (at < now - 60_000) throw new CrmError('Pick a time in the future.');
    if (at > now + 60 * 24 * 3_600_000) throw new CrmError('A campaign can be scheduled at most 60 days ahead.');
    scheduledAt = new Date(at).toISOString();
  }
  if (crm.campaigns.length >= MAX_CAMPAIGNS) throw new CrmError(`At most ${MAX_CAMPAIGNS} campaigns.`, 409);
  const campaign: Campaign = { id: randomUUID(), name, templateId: template.id, group, params, createdAt: new Date(now).toISOString(), ...(scheduledAt ? { scheduledAt } : {}), status: 'draft', sent: 0, failed: 0, skipped: 0, results: [] };
  return { crm: { ...crm, campaigns: [...crm.campaigns, campaign] }, campaign };
}

export function campaignById(crm: CrmFile, id: unknown): Campaign {
  const found = typeof id === 'string' ? crm.campaigns.find((c) => c.id === id) : undefined;
  if (!found) throw new CrmError('That campaign does not exist.', 404);
  return found;
}

const TIERS: Readonly<Record<string, number>> = { TIER_50: 50, TIER_250: 250, TIER_1K: 1000, TIER_2K: 2000, TIER_10K: 10_000, TIER_100K: 100_000, TIER_UNLIMITED: 1_000_000 };
/** The number of people a day that Meta's tier allows, or null for a tier we do not know. */
export const limitOfTier = (tier: string | null): number | null => (tier !== null && Object.hasOwn(TIERS, tier) ? (TIERS[tier] as number) : null);

/** The daily limit: Meta's own for the number when we have read it. WHATSAPP_DAILY_CAP can only hold it lower; without either, the default. */
export function dailyCap(env: NodeJS.ProcessEnv = process.env, metaLimit?: number): number {
  const set = Number(env['WHATSAPP_DAILY_CAP']);
  const ours = Number.isInteger(set) && set > 0 ? set : null;
  if (metaLimit === undefined) return ours ?? DEFAULT_DAILY_CAP;
  return ours === null ? metaLimit : Math.min(ours, metaLimit);
}

const dayOf = (now: number): string => new Date(now).toISOString().slice(0, 10);
export const sentToday = (crm: CrmFile, now: number): number => (crm.usage?.day === dayOf(now) ? crm.usage.sent : 0);
export const capLeft = (crm: CrmFile, cap: number, now: number): number => Math.max(0, cap - sentToday(crm, now));
/** Counts messages sent today; a new day starts again from zero. */
export const addSent = (crm: CrmFile, count: number, now: number): CrmFile => ({ ...crm, usage: { day: dayOf(now), sent: sentToday(crm, now) + count } });

/** The contacts a campaign still has to reach: in its group, who agreed, and not already in its results. At most one batch, or fewer when the daily limit leaves less room. */
export function nextRecipients(crm: CrmFile, campaign: Campaign, limit: number = CAMPAIGN_BATCH): { recipients: Contact[]; skipped: number; remaining: number } {
  const done = new Set(campaign.results.map((r) => r.phone));
  const inGroup = crm.contacts.filter((c) => campaign.group === null || c.groups.includes(campaign.group));
  const waiting = inGroup.filter((c) => !done.has(c.phone));
  const agreed = waiting.filter((c) => c.optIn === 'yes');
  const take = Math.max(0, Math.min(CAMPAIGN_BATCH, limit));
  return { recipients: agreed.slice(0, take), skipped: waiting.length - agreed.length, remaining: Math.max(0, agreed.length - take) };
}

export function recordCampaign(crm: CrmFile, id: string, results: CampaignResult[], skipped: number, remaining: number): CrmFile {
  return {
    ...crm,
    campaigns: crm.campaigns.map((c) => {
      if (c.id !== id) return c;
      const merged = [...c.results, ...results].slice(-MAX_RESULTS);
      return { ...c, results: merged, sent: c.sent + results.filter((r) => r.messageId).length, failed: c.failed + results.filter((r) => r.error).length, skipped: skipped, status: remaining > 0 ? 'sending' : 'done' };
    }),
  };
}

/** Marks a campaign finished without sending anything more (nobody is left to reach). */
export const closeCampaign = (crm: CrmFile, id: string): CrmFile => ({ ...crm, campaigns: crm.campaigns.map((c) => (c.id === id ? { ...c, status: 'done' } : c)) });

export function deleteCampaign(crm: CrmFile, id: unknown): CrmFile {
  const campaign = campaignById(crm, id);
  return { ...crm, campaigns: crm.campaigns.filter((c) => c.id !== campaign.id) };
}

/* ───────────────────────── sequences ───────────────────────── */

export function createSequence(crm: CrmFile, input: { name: unknown; group: unknown; steps: unknown }): { crm: CrmFile; sequence: Sequence } {
  const name = text(input.name)?.slice(0, 80);
  if (!name) throw new CrmError('Give the sequence a name.');
  const group = cleanGroup(input.group);
  if (!crm.groups.includes(group)) throw new CrmError('That group does not exist.', 404);
  const rawSteps = Array.isArray(input.steps) ? input.steps : [];
  if (rawSteps.length === 0 || rawSteps.length > 10) throw new CrmError('A sequence has 1 to 10 steps.');
  const steps = rawSteps.map((s, i): SequenceStep => {
    const step = isRecord(s) ? s : {};
    const delay = Number(step['delayHours']);
    if (!Number.isFinite(delay) || delay < 0 || delay > 24 * 30) throw new CrmError(`Step ${i + 1}: the wait is 0 to 720 hours.`);
    const template = templateById(crm, step['templateId']);
    if (template.status !== 'approved') throw new CrmError(`Step ${i + 1}: only an approved template can be sent.`, 409);
    if (template.unsendable) throw new CrmError(`Step ${i + 1}: that template cannot be sent from here. ${template.unsendable}`, 409);
    const params = strings(step['params']);
    fillParams(template, params, { id: 'probe', phone: '10000000000', groups: [], optIn: 'yes', source: 'manual', createdAt: new Date(0).toISOString() });
    return { delayHours: delay, templateId: template.id, params };
  });
  if (crm.sequences.length >= MAX_SEQUENCES) throw new CrmError(`At most ${MAX_SEQUENCES} sequences.`, 409);
  const sequence: Sequence = { id: randomUUID(), name, enabled: false, group, steps };
  return { crm: { ...crm, sequences: [...crm.sequences, sequence] }, sequence };
}

export function setSequenceEnabled(crm: CrmFile, id: unknown, enabled: unknown): CrmFile {
  const found = typeof id === 'string' ? crm.sequences.find((s) => s.id === id) : undefined;
  if (!found) throw new CrmError('That sequence does not exist.', 404);
  return { ...crm, sequences: crm.sequences.map((s) => (s.id === found.id ? { ...s, enabled: enabled === true } : s)) };
}

export function deleteSequence(crm: CrmFile, id: unknown): CrmFile {
  const found = typeof id === 'string' ? crm.sequences.find((s) => s.id === id) : undefined;
  if (!found) throw new CrmError('That sequence does not exist.', 404);
  return { ...crm, sequences: crm.sequences.filter((s) => s.id !== found.id), enrollments: crm.enrollments.filter((e) => e.sequenceId !== found.id) };
}

/** Starts every enabled sequence for the contacts in its group who agreed and have not been in it before. A finished enrolment stays (past its last step), so nobody is put through a sequence twice. */
export function enrollNew(crm: CrmFile, now: number): CrmFile {
  const added: Enrollment[] = [];
  for (const sequence of crm.sequences) {
    if (!sequence.enabled || sequence.steps.length === 0) continue;
    for (const contact of crm.contacts) {
      if (contact.optIn !== 'yes' || !contact.groups.includes(sequence.group)) continue;
      if (crm.enrollments.some((e) => e.contactId === contact.id && e.sequenceId === sequence.id)) continue;
      added.push({ contactId: contact.id, sequenceId: sequence.id, step: 0, nextAt: new Date(now + (sequence.steps[0] as SequenceStep).delayHours * 3_600_000).toISOString() });
    }
  }
  return added.length ? { ...crm, enrollments: [...crm.enrollments, ...added] } : crm;
}

/** The enrolments whose next step is due: not finished, and the time has come. */
export const dueEnrollments = (crm: CrmFile, now: number): Enrollment[] =>
  crm.enrollments.filter((e) => Date.parse(e.nextAt) <= now && e.step < (crm.sequences.find((s) => s.id === e.sequenceId)?.steps.length ?? 0));

/** After a step was sent: move to the next one, or finish (the step number then passes the last step). */
export function advanceEnrollment(crm: CrmFile, enrollment: Enrollment, now: number): CrmFile {
  const sequence = crm.sequences.find((s) => s.id === enrollment.sequenceId);
  const next = enrollment.step + 1;
  const step = sequence?.steps[next];
  const updated: Enrollment = { ...enrollment, step: next, nextAt: new Date(now + (step?.delayHours ?? 0) * 3_600_000).toISOString() };
  return { ...crm, enrollments: crm.enrollments.map((e) => (e.contactId === enrollment.contactId && e.sequenceId === enrollment.sequenceId ? updated : e)) };
}

/* ───────────────────────── flows ───────────────────────── */

export function createFlow(crm: CrmFile, input: { name: unknown; keywords: unknown; reply: unknown; addToGroup?: unknown; buttons?: unknown }): { crm: CrmFile; flow: Flow } {
  const name = text(input.name)?.slice(0, 80);
  if (!name) throw new CrmError('Give the flow a name.');
  const keywords = [...new Set((Array.isArray(input.keywords) ? strings(input.keywords) : typeof input.keywords === 'string' ? input.keywords.split(/[,\n]/) : []).map((k) => k.trim().toLowerCase()).filter(Boolean))];
  if (keywords.length === 0 || keywords.length > 20 || keywords.some((k) => k.length > 40)) throw new CrmError('Give 1 to 20 keywords, each up to 40 characters.');
  const reply = text(input.reply);
  if (!reply) throw new CrmError('Write the reply.');
  if (reply.length > 1024) throw new CrmError('The reply can be at most 1024 characters.');
  const group = input.addToGroup === undefined || input.addToGroup === null || input.addToGroup === '' ? null : cleanGroup(input.addToGroup);
  if (group !== null && !crm.groups.includes(group)) throw new CrmError('That group does not exist.', 404);
  if (crm.flows.length >= MAX_FLOWS) throw new CrmError(`At most ${MAX_FLOWS} flows.`, 409);
  const buttons = cleanButtons(input.buttons, 20);
  const flow: Flow = { id: randomUUID(), name, enabled: false, keywords, reply, ...(buttons.length ? { buttons } : {}), ...(group ? { addToGroup: group } : {}) };
  return { crm: { ...crm, flows: [...crm.flows, flow] }, flow };
}

export function setFlowEnabled(crm: CrmFile, id: unknown, enabled: unknown): CrmFile {
  const found = typeof id === 'string' ? crm.flows.find((f) => f.id === id) : undefined;
  if (!found) throw new CrmError('That flow does not exist.', 404);
  return { ...crm, flows: crm.flows.map((f) => (f.id === found.id ? { ...f, enabled: enabled === true } : f)) };
}

export function deleteFlow(crm: CrmFile, id: unknown): CrmFile {
  const found = typeof id === 'string' ? crm.flows.find((f) => f.id === id) : undefined;
  if (!found) throw new CrmError('That flow does not exist.', 404);
  return { ...crm, flows: crm.flows.filter((f) => f.id !== found.id) };
}

/** The first enabled flow whose keyword appears as a whole word in the message. */
export function matchFlow(crm: CrmFile, message: string): Flow | null {
  const words = message.toLowerCase();
  return (
    crm.flows.find((f) => f.enabled && f.keywords.some((k) => new RegExp(`(^|[^\\p{L}\\p{N}])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(words))) ?? null
  );
}

/* ───────────────────────── default replies ───────────────────────── */

const kindOf = (value: unknown): DefaultKind => {
  if (value === 'welcome' || value === 'fallback') return value;
  throw new CrmError('Pick which reply: welcome or no-match.');
};

/** Saves the words of a default reply. A reply that is new starts off; changing the words of one that is on keeps it on. */
export function setDefaultReply(crm: CrmFile, input: { kind: unknown; reply: unknown; buttons?: unknown }): CrmFile {
  const kind = kindOf(input.kind);
  const reply = text(input.reply);
  if (!reply) throw new CrmError('Write the reply.');
  if (reply.length > 1024) throw new CrmError('The reply can be at most 1024 characters.');
  const buttons = cleanButtons(input.buttons, 20);
  const current = crm.defaults?.[kind];
  const saved: DefaultReply = { enabled: current?.enabled === true, reply, ...(buttons.length ? { buttons } : {}) };
  return { ...crm, defaults: { ...crm.defaults, [kind]: saved } };
}

export function setDefaultEnabled(crm: CrmFile, kind: unknown, enabled: unknown): CrmFile {
  const which = kindOf(kind);
  const current = crm.defaults?.[which];
  if (!current) throw new CrmError('Write that reply first.', 404);
  return { ...crm, defaults: { ...crm.defaults, [which]: { ...current, enabled: enabled === true } } };
}

export function clearDefaultReply(crm: CrmFile, kind: unknown): CrmFile {
  const which = kindOf(kind);
  if (!crm.defaults?.[which]) throw new CrmError('That reply is not set.', 404);
  const { [which]: _gone, ...rest } = crm.defaults;
  const { defaults: _old, ...others } = crm;
  return Object.keys(rest).length ? { ...others, defaults: rest } : others;
}

export interface DefaultSituation {
  phone: string;
  /** The sender was already a contact before this message. */
  known: boolean;
  /** An enabled flow answers this message. */
  matched: boolean;
  /** The message is typed text (a tapped button or a picture is not answered by the no-match reply). */
  typed: boolean;
}

/**
 * Which default reply, if any, answers a message that has just arrived. A flow that matches always wins. Someone new gets the welcome;
 * a known person who typed something no flow understands gets the no-match reply, but only once a day. The returned document records
 * that, so it must be saved when a reply is sent.
 */
export function pickDefaultReply(crm: CrmFile, situation: DefaultSituation, now: number): { crm: CrmFile; kind: DefaultKind | null; reply: DefaultReply | null } {
  const none = { crm, kind: null, reply: null };
  if (situation.matched) return none;
  const welcome = crm.defaults?.welcome;
  if (!situation.known) return welcome?.enabled ? { crm, kind: 'welcome', reply: welcome } : none;
  const fallback = crm.defaults?.fallback;
  if (!situation.typed || !fallback?.enabled) return none;
  const last = Date.parse(crm.defaults?.fallbackAt?.[situation.phone] ?? '');
  if (Number.isFinite(last) && now - last < FALLBACK_COOLDOWN_MS) return none;
  const recent = Object.entries(crm.defaults?.fallbackAt ?? {}).filter(([, at]) => now - Date.parse(at) < FALLBACK_COOLDOWN_MS);
  const fallbackAt = { ...Object.fromEntries(recent), [situation.phone]: new Date(now).toISOString() };
  return { crm: { ...crm, defaults: { ...crm.defaults, fallbackAt } }, kind: 'fallback', reply: fallback };
}

/** The scheduled campaigns whose time has come and that still have people to reach. */
export const dueCampaigns = (crm: CrmFile, now: number): Campaign[] => crm.campaigns.filter((c) => c.scheduledAt !== undefined && Date.parse(c.scheduledAt) <= now && c.status !== 'done');

/* ───────────────────────── tracked links ───────────────────────── */

const CODE = /^[A-Za-z0-9]{3,12}$/;

export function createLink(crm: CrmFile, input: { name: unknown; phone: unknown; code?: unknown; text?: unknown }, now: number): { crm: CrmFile; link: TrackedLink } {
  const name = text(input.name)?.slice(0, 80);
  if (!name) throw new CrmError('Give the link a name.');
  const phone = digitsOf(input.phone);
  if (!isSendableNumber(phone)) throw new CrmError('The business number must include the country code, such as 919800000001.');
  const given = text(input.code);
  const code = (given ?? name.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8)).toUpperCase();
  if (!CODE.test(code)) throw new CrmError('The code is 3 to 12 letters or numbers.');
  if (crm.links.some((l) => l.code === code)) throw new CrmError('Another link already uses that code.', 409);
  const words = text(input.text) ?? '';
  if (words.length > 200) throw new CrmError('The message can be at most 200 characters.');
  if (crm.links.length >= MAX_LINKS) throw new CrmError(`At most ${MAX_LINKS} links.`, 409);
  const link: TrackedLink = { id: randomUUID(), name, code, phone, text: words, views: 0, createdAt: new Date(now).toISOString() };
  return { crm: { ...crm, links: [...crm.links, link] }, link };
}

export function deleteLink(crm: CrmFile, id: unknown): CrmFile {
  const found = typeof id === 'string' ? crm.links.find((l) => l.id === id) : undefined;
  if (!found) throw new CrmError('That link does not exist.', 404);
  return { ...crm, links: crm.links.filter((l) => l.id !== found.id) };
}

export const countView = (crm: CrmFile, id: string): CrmFile => ({ ...crm, links: crm.links.map((l) => (l.id === id ? { ...l, views: l.views + 1 } : l)) });

/** Where the link sends the visitor: a chat with the business, with the words and the code already written. */
export const linkTarget = (link: TrackedLink): string => `https://wa.me/${link.phone}?text=${encodeURIComponent(`${link.text ? `${link.text} ` : ''}ref:${link.code}`)}`;

/* ───────────────────────── events to another system ───────────────────────── */

/** Where events may be sent: a public https address. Private, local and internal names are refused so this cannot be pointed at our own network. */
export function cleanEventsUrl(value: unknown): string {
  const raw = text(value);
  let url: URL;
  try {
    url = new URL(raw ?? '');
  } catch {
    throw new CrmError('That address is not valid.');
  }
  const host = url.hostname.toLowerCase();
  const literalIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':') || host.startsWith('[');
  if (url.protocol !== 'https:' || url.username || url.password || url.port !== '' || literalIp || host === 'localhost' || !host.includes('.') || /\.(local|internal|localhost|lan|home)$/.test(host)) {
    throw new CrmError('Use a public https address with a name (no port, no IP number).');
  }
  return url.toString();
}
