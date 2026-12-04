/**
 * One client's WhatsApp customer book and automation, kept in one document per client (whatsapp-crm-<client>.json): contacts and the groups
 * they are in, message templates, campaigns (a template sent to a group), sequences (timed follow-ups) and flows (keyword auto-replies).
 *
 * Everything here is pure: it reads and changes the document and sends nothing. Sending is done by the callers (api/whatsapp-crm.ts,
 * lib/whatsapp-automation.ts) through lib/whatsapp.ts. A marketing message may go only to a contact who agreed to receive it, so every
 * contact carries an opt-in state and a campaign skips anyone whose state is not "yes".
 */
import { randomUUID } from 'node:crypto';
import { isSendableNumber } from './whatsapp.js';

export const MAX_CONTACTS = 5000;
export const MAX_GROUPS = 50;
export const MAX_TEMPLATES = 100;
export const MAX_CAMPAIGNS = 200;
export const MAX_SEQUENCES = 30;
export const MAX_FLOWS = 50;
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
  status: TemplateStatus;
  rejectedReason?: string;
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
  /** The group the sender is added to, if any. */
  addToGroup?: string;
}

export interface CrmFile {
  contacts: Contact[];
  groups: string[];
  templates: Template[];
  campaigns: Campaign[];
  sequences: Sequence[];
  enrollments: Enrollment[];
  flows: Flow[];
}

export const EMPTY_CRM: CrmFile = { contacts: [], groups: [], templates: [], campaigns: [], sequences: [], enrollments: [], flows: [] };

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
      return { id: need(e['id'], w, 'id'), name: need(e['name'], w, 'name'), language: need(e['language'], w, 'language'), category, body: need(e['body'], w, 'body'), examples: strings(e['examples']), status, ...(reason ? { rejectedReason: reason } : {}), createdAt: when(e['createdAt'], w, 'createdAt') };
    }),
    campaigns: listOf(raw, 'campaigns', (e, w): Campaign => {
      const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
      const results = Array.isArray(e['results'])
        ? e['results'].flatMap((r): CampaignResult[] => (isRecord(r) && typeof r['phone'] === 'string' ? [{ phone: r['phone'], ...(text(r['messageId']) ? { messageId: text(r['messageId']) as string } : {}), ...(text(r['error']) ? { error: text(r['error']) as string } : {}) }] : []))
        : [];
      return { id: need(e['id'], w, 'id'), name: need(e['name'], w, 'name'), templateId: need(e['templateId'], w, 'templateId'), group: text(e['group']), params: strings(e['params']), createdAt: when(e['createdAt'], w, 'createdAt'), status: e['status'] === 'sending' || e['status'] === 'done' ? e['status'] : 'draft', sent: num(e['sent']), failed: num(e['failed']), skipped: num(e['skipped']), results };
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
      return { id: need(e['id'], w, 'id'), name: need(e['name'], w, 'name'), enabled: e['enabled'] === true, keywords: strings(e['keywords']), reply: need(e['reply'], w, 'reply'), ...(group ? { addToGroup: group } : {}) };
    }),
  };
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
  const optIn: OptIn = input.optIn === 'yes' || input.optIn === 'no' ? input.optIn : 'unknown';
  const existing = crm.contacts.find((c) => c.phone === phone);
  if (existing) {
    const merged: Contact = { ...existing, ...(name && !existing.name ? { name } : {}), groups: [...new Set([...existing.groups, ...groups])], optIn: input.optIn === undefined ? existing.optIn : optIn };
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
  const optIn: OptIn = change.optIn === 'yes' || change.optIn === 'no' || change.optIn === 'unknown' ? change.optIn : current.optIn;
  const name = change.name === undefined ? current.name : (text(change.name)?.slice(0, 80) ?? undefined);
  const { name: _old, ...rest } = current;
  const updated: Contact = { ...rest, ...(name ? { name } : {}), groups: [...new Set(groups)], optIn };
  return { ...crm, groups: withGroups(crm, groups), contacts: crm.contacts.map((c, i) => (i === index ? updated : c)) };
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

export function createTemplate(crm: CrmFile, input: { name: unknown; language?: unknown; category?: unknown; body: unknown; examples?: unknown }, now: number): { crm: CrmFile; template: Template } {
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
  const template: Template = { id: randomUUID(), name, language, category: input.category === 'UTILITY' ? 'UTILITY' : 'MARKETING', body, examples: examples.slice(0, count), status: 'draft', createdAt: new Date(now).toISOString() };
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
}

export function applyMetaStatuses(crm: CrmFile, statuses: MetaTemplateStatus[]): { crm: CrmFile; changed: number } {
  let changed = 0;
  const templates = crm.templates.map((t) => {
    if (t.status === 'draft') return t;
    const seen = statuses.find((s) => s.name === t.name && s.language === t.language);
    if (!seen) return t;
    const status: TemplateStatus = seen.status === 'APPROVED' ? 'approved' : seen.status === 'REJECTED' ? 'rejected' : seen.status === 'PAUSED' || seen.status === 'DISABLED' ? 'paused' : 'pending';
    const reason = status === 'rejected' && seen.rejectedReason && seen.rejectedReason !== 'NONE' ? seen.rejectedReason : undefined;
    if (status === t.status && reason === t.rejectedReason) return t;
    changed++;
    const { rejectedReason: _r, ...rest } = t;
    return { ...rest, status, ...(reason ? { rejectedReason: reason } : {}) };
  });
  return { crm: { ...crm, templates }, changed };
}

/** The values for a template's variables: "{name}" becomes the contact's name (or "there"), and missing ones are an error rather than a blank. */
export function fillParams(template: Template, params: readonly string[], contact: Contact): string[] {
  const count = placeholderCount(template.body);
  const filled = params.slice(0, count).map((p) => p.replace(/\{name\}/g, contact.name?.split(/\s+/)[0] ?? 'there').trim());
  if (filled.length < count || filled.some((p) => !p)) throw new CrmError(`The template has ${count} variable(s); give a value for each.`);
  return filled;
}

/* ───────────────────────── campaigns ───────────────────────── */

export function createCampaign(crm: CrmFile, input: { name: unknown; templateId: unknown; group?: unknown; params?: unknown }, now: number): { crm: CrmFile; campaign: Campaign } {
  const name = text(input.name)?.slice(0, 80);
  if (!name) throw new CrmError('Give the campaign a name.');
  const template = templateById(crm, input.templateId);
  if (template.status !== 'approved') throw new CrmError('Only a template Meta has approved can be sent. Submit it and wait for the approval.', 409);
  const group = input.group === undefined || input.group === null || input.group === '' ? null : cleanGroup(input.group);
  if (group !== null && !crm.groups.includes(group)) throw new CrmError('That group does not exist.', 404);
  const params = strings(input.params);
  const probe: Contact = { id: 'probe', phone: '10000000000', groups: [], optIn: 'yes', source: 'manual', createdAt: new Date(now).toISOString() };
  fillParams(template, params, probe);
  if (crm.campaigns.length >= MAX_CAMPAIGNS) throw new CrmError(`At most ${MAX_CAMPAIGNS} campaigns.`, 409);
  const campaign: Campaign = { id: randomUUID(), name, templateId: template.id, group, params, createdAt: new Date(now).toISOString(), status: 'draft', sent: 0, failed: 0, skipped: 0, results: [] };
  return { crm: { ...crm, campaigns: [...crm.campaigns, campaign] }, campaign };
}

export function campaignById(crm: CrmFile, id: unknown): Campaign {
  const found = typeof id === 'string' ? crm.campaigns.find((c) => c.id === id) : undefined;
  if (!found) throw new CrmError('That campaign does not exist.', 404);
  return found;
}

/** The contacts a campaign still has to reach: in its group, who agreed, and not already in its results. At most one batch. */
export function nextRecipients(crm: CrmFile, campaign: Campaign): { recipients: Contact[]; skipped: number; remaining: number } {
  const done = new Set(campaign.results.map((r) => r.phone));
  const inGroup = crm.contacts.filter((c) => campaign.group === null || c.groups.includes(campaign.group));
  const waiting = inGroup.filter((c) => !done.has(c.phone));
  const agreed = waiting.filter((c) => c.optIn === 'yes');
  return { recipients: agreed.slice(0, CAMPAIGN_BATCH), skipped: waiting.length - agreed.length, remaining: Math.max(0, agreed.length - CAMPAIGN_BATCH) };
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

export function createFlow(crm: CrmFile, input: { name: unknown; keywords: unknown; reply: unknown; addToGroup?: unknown }): { crm: CrmFile; flow: Flow } {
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
  const flow: Flow = { id: randomUUID(), name, enabled: false, keywords, reply, ...(group ? { addToGroup: group } : {}) };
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
