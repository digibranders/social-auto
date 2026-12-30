/**
 * One client's WhatsApp customer book and automation, kept in one document per client (whatsapp-crm-<client>.json): contacts and the groups
 * they are in, message templates, campaigns (a template sent to a group), sequences (timed follow-ups) and flows (keyword auto-replies).
 *
 * Contacts and groups are in whatsapp-crm-contacts.ts, templates in whatsapp-crm-templates.ts, and what they share in whatsapp-crm-base.ts;
 * all of their exports are re-exported here, so callers keep importing from this file.
 *
 * Everything here is pure: it reads and changes the document and sends nothing. Sending is done by the callers (api/whatsapp-crm.ts,
 * lib/whatsapp-automation.ts) through lib/whatsapp.ts. A marketing message may go only to a contact who agreed to receive it, so every
 * contact carries an opt-in state and a campaign skips anyone whose state is not "yes". A person who writes STOP is also listed in
 * `stopped`, apart from the contacts, so that editing, importing or deleting a contact never undoes it: only their own START does.
 */

import { randomUUID } from 'node:crypto';
import { parseFlowGraphs, type FlowGraph } from './whatsapp-flow-model.js';
import { isSendableNumber } from './whatsapp.js';
import { readEnrollment, readSequence, readSequenceSend, type Enrollment, type Sequence, type SequenceSend } from './whatsapp-sequences.js';
import { parseSettings, type WorkspaceSettings } from './whatsapp-settings.js';
import { cleanFallbacks } from './whatsapp-fallbacks.js';
import { isBlocked, parseContactLists, type ContactLists } from './whatsapp-crm-contact-numbers.js';
import { PHONE_DIGITS, MAX_FALLBACK_LENGTH, CrmError, isRecord, text, isTime, strings, need, when, cleanGroup, cleanButtons } from './whatsapp-crm-base.js';
import { type Contact, type GroupDetail, readContact, digitsOf, addContact, hasStopped, cleanPhones, parseCustomFields, parseGroupDetails, type CustomField } from './whatsapp-crm-contacts.js';
import { type Template, readTemplate, templateById, fillParams } from './whatsapp-crm-templates.js';
import type { MediaChoice, SendExtras, SendMedia } from './whatsapp-template-shape.js';
import { FILE_ID } from './whatsapp-files.js';

export * from './whatsapp-crm-contacts.js';
export * from './whatsapp-crm-upload.js';
export * from './whatsapp-crm-contact-numbers.js';
export * from './whatsapp-crm-templates.js';
export * from './whatsapp-sequences.js';
export * from './whatsapp-settings.js';
export { cleanFallbacks } from './whatsapp-fallbacks.js';
export { cleanButtons, CrmError } from './whatsapp-crm-base.js';

export const MAX_CAMPAIGNS = 200;
const MAX_DESCRIPTION = 300;
/** A claim older than this belongs to a run that died part way: those people are never tried again. */
const CLAIM_STALE_MS = 30 * 60_000;
export const MAX_FLOWS = 50;
export const MAX_LINKS = 50;

/** The most a campaign sends in one request; a bigger group is sent in several rounds. */
export const CAMPAIGN_BATCH = 100;

export interface CampaignResult {
  phone: string;
  messageId?: string;
  error?: string;
  /** Meta's number for the error (such as 131026), when the refusal came with one. */
  code?: number;
  /** The furthest Meta's delivery updates got, kept here so it outlives the chat's newest messages. */
  status?: DeliveryState;
  /** Why Meta did not deliver a message it had taken. */
  deliveryError?: string;
}

export type DeliveryState = 'delivered' | 'read' | 'failed';

/** The people a run is sending to right now. Kept before the first send, so no other run (and no restart) can send to them again. */
export interface CampaignClaim {
  phones: string[];
  at: string;
}

export interface Campaign {
  id: string;
  name: string;
  templateId: string;
  /** The group it goes to; null means every contact who agreed. */
  group: string | null;
  /** What fills {{1}}, {{2}}…; "{name}" becomes the contact's first name and $first_name, $last_name and $phone_number the matching field. */
  params: string[];
  /** Whether only people who agreed (opt-in "yes") are sent to. When false, people whose answer is unknown are sent to as well; people who said no or sent STOP never are. */
  optedInOnly?: boolean;
  /** When set, the campaign goes to exactly these numbers and `group` is null. */
  phones?: string[];
  /** The text to use for a field ($first_name is "first_name") when a contact has no value for it. */
  fallbacks?: Record<string, string>;
  createdAt: string;
  /** When to send it (ISO); the timer sends it at or after this time. Missing means it waits for "Send now". */
  scheduledAt?: string;
  status: 'draft' | 'sending' | 'done';
  sent: number;
  failed: number;
  skipped: number;
  results: CampaignResult[];
  /** A note for her own use; never sent. */
  description?: string;
  /** When she confirmed the send, or the first batch of a scheduled one went. The timer carries on with a campaign that has it. */
  startedAt?: string;
  claim?: CampaignClaim;
  /** The files its template shows: the heading's, or one for each card. Meta keeps an uploaded one for 30 days; a kept one is uploaded again. */
  media?: MediaChoice[];
  /** When its limited-time offer ends (ISO). */
  offerEndsAt?: string;
}

/** How long a campaign with files may wait: a little under the 30 days Meta keeps an uploaded file. */
const MEDIA_SCHEDULE_DAYS = 29;

/** The files and offer end a campaign sends with each message. */
export const campaignExtras = (campaign: Pick<Campaign, 'offerEndsAt'>, media: readonly SendMedia[]): SendExtras => ({
  ...(media.length ? { media } : {}),
  ...(campaign.offerEndsAt ? { offerEndsAt: Date.parse(campaign.offerEndsAt) } : {}),
});

/** The files given with a send, each checked: Meta's media id is digits. */
export function cleanSendMedia(value: unknown): MediaChoice[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 10) throw new CrmError('Those files are not valid. Add them again.');
  return value.map((raw) => {
    const given = isRecord(raw) ? raw : {};
    const id = text(given['id']);
    const fileId = text(given['fileId']);
    const filename = text(given['filename'])?.slice(0, 200);
    if ((id !== null && !/^\d{5,30}$/.test(id)) || (fileId !== null && !FILE_ID.test(fileId)) || (id === null && fileId === null)) throw new CrmError('Those files are not valid. Add them again.');
    return { ...(id ? { id } : {}), ...(fileId ? { fileId } : {}), ...(filename ? { filename } : {}) };
  });
}

/** The moment an offer ends, from what was typed or sent. */
export function cleanOfferEnd(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  if (Number.isNaN(at)) throw new CrmError('The end of the offer is not a valid date and time.');
  return at;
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

export interface CrmFile extends ContactLists {
  contacts: Contact[];
  /** The customer's own contact fields (whatsapp-crm-fields.ts). */
  customFields?: CustomField[];
  groups: string[];
  /** Each group's description, tags and the day it was made, by its name. */
  groupDetails?: Record<string, GroupDetail>;
  templates: Template[];
  campaigns: Campaign[];
  sequences: Sequence[];
  enrollments: Enrollment[];
  /** The newest sequence sends, for the detail page (whatsapp-sequences.ts). */
  sequenceLog?: SequenceSend[];
  settings?: WorkspaceSettings;
  flows: Flow[];
  /** Visual flows drawn in the dashboard (lib/whatsapp-flow-model.ts). */
  flowGraphs?: FlowGraph[];
  links: TrackedLink[];
  defaults?: Defaults;
  usage?: Usage;
  events?: EventsTarget;
  /** The daily limit Meta gives this number, from the last time we asked. */
  metaLimit?: number;
  /** Set while her online store sends order updates, so room is kept for them. */
  sendsOrders?: true;
  /** People who wrote STOP (phone to ISO time). Their contact is never marked as agreed while they are listed. */
  stopped?: Record<string, string>;
}

export const EMPTY_CRM: CrmFile = { contacts: [], groups: [], templates: [], campaigns: [], sequences: [], enrollments: [], flows: [], links: [] };

function listOf<T>(raw: Record<string, unknown>, key: string, read: (entry: Record<string, unknown>, where: string) => T): T[] {
  const value = raw[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`whatsapp-crm.json: "${key}" must be an array`);
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`whatsapp-crm.json: ${key}[${index}] must be an object`);
    return read(entry, `${key}[${index}]`);
  });
}

export function parseCrmFile(raw: unknown): CrmFile {
  if (!isRecord(raw)) throw new Error('whatsapp-crm.json must be an object');
  return {
    contacts: listOf(raw, 'contacts', readContact),
    ...parseCustomFields(raw['customFields']),
    groups: strings(raw['groups']),
    ...parseGroupDetails(raw['groupDetails']),
    templates: listOf(raw, 'templates', readTemplate),
    campaigns: listOf(raw, 'campaigns', (e, w): Campaign => {
      const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
      const results = Array.isArray(e['results'])
        ? e['results'].flatMap((r): CampaignResult[] => (isRecord(r) && typeof r['phone'] === 'string' ? [{ phone: r['phone'], ...(text(r['messageId']) ? { messageId: text(r['messageId']) as string } : {}), ...(text(r['error']) ? { error: text(r['error']) as string } : {}), ...(typeof r['code'] === 'number' && Number.isInteger(r['code']) ? { code: r['code'] } : {}), ...(r['status'] === 'delivered' || r['status'] === 'read' || r['status'] === 'failed' ? { status: r['status'] } : {}), ...(text(r['deliveryError']) ? { deliveryError: text(r['deliveryError']) as string } : {}) }] : []))
        : [];
      const phones = strings(e['phones']).filter((p) => PHONE_DIGITS.test(p));
      const fallbacks = isRecord(e['fallbacks']) ? Object.fromEntries(Object.entries(e['fallbacks']).flatMap(([key, value]) => (text(value) ? [[key, (text(value) as string).slice(0, MAX_FALLBACK_LENGTH)]] : []))) : {};
      const claim = isRecord(e['claim']) && isTime(e['claim']['at']) ? { phones: strings(e['claim']['phones']).filter((p) => PHONE_DIGITS.test(p)), at: e['claim']['at'] as string } : null;
      const media = cleanSendMedia(e['media']);
      const notes = { ...(text(e['description']) ? { description: text(e['description']) as string } : {}), ...(isTime(e['startedAt']) ? { startedAt: e['startedAt'] } : {}), ...(claim ? { claim } : {}), ...(media.length ? { media } : {}), ...(isTime(e['offerEndsAt']) ? { offerEndsAt: e['offerEndsAt'] } : {}) };
      return { ...notes, id: need(e['id'], w, 'id'), name: need(e['name'], w, 'name'), templateId: need(e['templateId'], w, 'templateId'), group: text(e['group']), params: strings(e['params']), optedInOnly: e['optedInOnly'] !== false, ...(phones.length ? { phones } : {}), ...(Object.keys(fallbacks).length ? { fallbacks } : {}), createdAt: when(e['createdAt'], w, 'createdAt'), ...(isTime(e['scheduledAt']) ? { scheduledAt: e['scheduledAt'] } : {}), status: e['status'] === 'sending' || e['status'] === 'done' ? e['status'] : 'draft', sent: num(e['sent']), failed: num(e['failed']), skipped: num(e['skipped']), results };
    }),
    sequences: listOf(raw, 'sequences', readSequence),
    enrollments: listOf(raw, 'enrollments', readEnrollment),
    ...(raw['sequenceLog'] === undefined ? {} : { sequenceLog: listOf(raw, 'sequenceLog', readSequenceSend) }),
    ...parseSettings(raw['settings']),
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
    ...parseContactLists(raw),
    ...(isRecord(raw['usage']) && typeof raw['usage']['day'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw['usage']['day']) && typeof raw['usage']['sent'] === 'number' && raw['usage']['sent'] >= 0 ? { usage: { day: raw['usage']['day'], sent: Math.floor(raw['usage']['sent']) } } : {}),
    ...(typeof raw['metaLimit'] === 'number' && Number.isInteger(raw['metaLimit']) && raw['metaLimit'] > 0 ? { metaLimit: raw['metaLimit'] } : {}),
    ...(raw['sendsOrders'] === true ? { sendsOrders: true as const } : {}),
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

export function createCampaign(crm: CrmFile, input: { name: unknown; templateId: unknown; group?: unknown; params?: unknown; scheduledAt?: unknown; phones?: unknown; optedInOnly?: unknown; fallbacks?: unknown; description?: unknown; media?: unknown; offerEndsAt?: unknown }, now: number): { crm: CrmFile; campaign: Campaign } {
  const name = text(input.name)?.slice(0, 80);
  if (!name) throw new CrmError('Give the campaign a name.');
  const template = templateById(crm, input.templateId);
  if (template.status !== 'approved') throw new CrmError('Only a template Meta has approved can be sent. Submit it and wait for the approval.', 409);
  if (template.unsendable) throw new CrmError(`That template cannot be sent from here. ${template.unsendable}`, 409);
  if (template.auth) throw new CrmError('A login code is sent to one person at a time, not as a campaign.', 409);
  if (input.optedInOnly !== undefined && input.optedInOnly !== null && typeof input.optedInOnly !== 'boolean') throw new CrmError('optedInOnly is true or false.');
  const optedInOnly = input.optedInOnly !== false;
  const phones = cleanPhones(input.phones);
  const wanted = input.group === undefined || input.group === null || input.group === '' ? null : cleanGroup(input.group);
  // Given numbers win over a group: the campaign goes to exactly those.
  const group = phones.length ? null : wanted;
  if (group !== null && !crm.groups.includes(group)) throw new CrmError('That group does not exist.', 404);
  const fallbacks = cleanFallbacks(input.fallbacks);
  const params = strings(input.params);
  // The probe has every field, so only the number of values is checked here; a contact lacking a field is found when it is sent to.
  const probe: Contact = { id: 'probe', phone: '10000000000', name: 'Probe Person', groups: [], optIn: 'yes', source: 'manual', createdAt: new Date(now).toISOString() };
  const media = cleanSendMedia(input.media);
  const offerEnds = template.offer?.expires ? cleanOfferEnd(input.offerEndsAt) : undefined;
  // Only the number of files is checked here: Meta's ids are filled in when it is sent.
  fillParams(template, params, probe, fallbacks, { media: media.map((m) => ({ id: m.id ?? '0' })), ...(offerEnds === undefined ? {} : { offerEndsAt: offerEnds }) }, now);
  let scheduledAt: string | undefined;
  if (input.scheduledAt !== undefined && input.scheduledAt !== null && input.scheduledAt !== '') {
    const at = typeof input.scheduledAt === 'string' ? Date.parse(input.scheduledAt) : NaN;
    if (Number.isNaN(at)) throw new CrmError('That date and time is not valid.');
    if (at < now - 60_000) throw new CrmError('Pick a time in the future.');
    if (at > now + 60 * 24 * 3_600_000) throw new CrmError('A campaign can be scheduled at most 60 days ahead.');
    scheduledAt = new Date(at).toISOString();
    if (media.some((m) => !m.fileId) && at > now + MEDIA_SCHEDULE_DAYS * 24 * 3_600_000) throw new CrmError(`A campaign with files can be scheduled at most ${MEDIA_SCHEDULE_DAYS} days ahead.`);
    if (offerEnds !== undefined && at >= offerEnds) throw new CrmError('The offer ends before the campaign would be sent.');
  }
  if (crm.campaigns.length >= MAX_CAMPAIGNS) throw new CrmError(`At most ${MAX_CAMPAIGNS} campaigns.`, 409);
  const description = text(input.description)?.trim() ?? '';
  if (description.length > MAX_DESCRIPTION) throw new CrmError(`The description can be at most ${MAX_DESCRIPTION} characters.`);
  // Numbers that are not contacts yet become contacts whose answer is unknown; the ones already there are left as they are.
  let next = crm;
  for (const phone of phones) if (!next.contacts.some((c) => c.phone === phone)) next = addContact(next, { phone, optIn: 'unknown' }, now);
  const campaign: Campaign = {
    id: randomUUID(),
    name,
    templateId: template.id,
    group,
    params,
    optedInOnly,
    ...(description ? { description } : {}),
    ...(media.length ? { media } : {}),
    ...(offerEnds !== undefined ? { offerEndsAt: new Date(offerEnds).toISOString() } : {}),
    ...(phones.length ? { phones } : {}),
    ...(Object.keys(fallbacks).length ? { fallbacks } : {}),
    createdAt: new Date(now).toISOString(),
    ...(scheduledAt ? { scheduledAt } : {}),
    status: 'draft',
    sent: 0,
    failed: 0,
    skipped: 0,
    results: [],
  };
  return { crm: { ...next, campaigns: [...next.campaigns, campaign] }, campaign };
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

/** The part of the day's limit kept for order updates and login codes, which cannot wait until tomorrow: a fifth, for a customer who uses either. */
export const keptRoom = (crm: CrmFile, cap: number): number => (crm.sendsOrders || crm.templates.some((t) => t.auth && t.status === 'approved') ? Math.ceil(cap / 5) : 0);

/** What campaigns, sequences and staff notices may still send today. */
export const bulkLeft = (crm: CrmFile, cap: number, now: number): number => Math.max(0, capLeft(crm, cap, now) - keptRoom(crm, cap));

/** Counts messages sent today; a new day starts again from zero. */
export const addSent = (crm: CrmFile, count: number, now: number): CrmFile => ({ ...crm, usage: { day: dayOf(now), sent: sentToday(crm, now) + count } });

/** The contacts a campaign is meant for: the numbers it was given, else its group, else everyone. */
const audienceOf = (crm: CrmFile, campaign: Campaign): Contact[] => {
  const given = new Set(campaign.phones ?? []);
  return given.size > 0 ? crm.contacts.filter((c) => given.has(c.phone)) : crm.contacts.filter((c) => campaign.group === null || c.groups.includes(campaign.group));
};

/** Whether the campaign may message this contact: they agreed, or (when the campaign allows it) have not answered. Someone who said no or wrote STOP never. */
const mayReceive = (crm: CrmFile, campaign: Campaign, contact: Contact): boolean =>
  !hasStopped(crm, contact.phone) && !isBlocked(crm, contact.phone) && (contact.optIn === 'yes' || (campaign.optedInOnly === false && contact.optIn === 'unknown'));

/** How many people a campaign targets right now: the numbers it was given, or the contacts of its group (everyone for none) that its rules let it message. */
export function audienceCount(crm: CrmFile, campaign: Campaign): number {
  return campaign.phones?.length ? campaign.phones.length : audienceOf(crm, campaign).filter((c) => mayReceive(crm, campaign, c)).length;
}

/** The contacts a campaign still has to reach: its numbers or group, those it may message, and not already in its results. At most one batch, or fewer when the daily limit leaves less room. */
export function nextRecipients(crm: CrmFile, campaign: Campaign, limit: number = CAMPAIGN_BATCH): { recipients: Contact[]; skipped: number; remaining: number } {
  const done = new Set([...campaign.results.map((r) => r.phone), ...(campaign.claim?.phones ?? [])]);
  const waiting = audienceOf(crm, campaign).filter((c) => !done.has(c.phone));
  const agreed = waiting.filter((c) => mayReceive(crm, campaign, c));
  const take = Math.max(0, Math.min(CAMPAIGN_BATCH, limit));
  return { recipients: agreed.slice(0, take), skipped: waiting.length - agreed.length, remaining: Math.max(0, agreed.length - take) };
}

export function recordCampaign(crm: CrmFile, id: string, results: CampaignResult[], skipped: number, remaining: number): CrmFile {
  return {
    ...crm,
    campaigns: crm.campaigns.map((c) => {
      if (c.id !== id) return c;
      // Never trimmed: this list is also what stops a person being sent the same campaign again.
      const { claim: _released, ...rest } = c;
      return { ...rest, results: [...c.results, ...results], sent: c.sent + results.filter((r) => r.messageId).length, failed: c.failed + results.filter((r) => r.error).length, skipped: skipped, status: remaining > 0 ? 'sending' : 'done' };
    }),
  };
}

/** The people a campaign has not reached yet and still may, including the batch being sent. Nobody once it has finished. */
export function waitingFor(crm: CrmFile, campaign: Campaign): Contact[] {
  if (campaign.status === 'done') return [];
  const done = new Set(campaign.results.map((r) => r.phone));
  return audienceOf(crm, campaign).filter((c) => !done.has(c.phone) && mayReceive(crm, campaign, c));
}

/** What a run may do: send to `recipients` (now claimed for it), or the reason it may not. `crm` is to be saved either way. */
export interface CampaignBatchPlan {
  crm: CrmFile;
  recipients: Contact[];
  skipped: number;
  remaining: number;
  problem: 'busy' | 'limit' | 'nobody' | null;
}

const claimedNow = (crm: CrmFile, now: number): number => crm.campaigns.reduce((total, c) => total + (c.claim && now - Date.parse(c.claim.at) < CLAIM_STALE_MS ? c.claim.phones.length : 0), 0);

/** Records the people of a claim that was never reported as failed: they may or may not have got it, so they are not tried again. */
function dropStaleClaim(crm: CrmFile, id: string, now: number): CrmFile {
  const campaign = campaignById(crm, id);
  if (!campaign.claim || now - Date.parse(campaign.claim.at) < CLAIM_STALE_MS) return crm;
  const lost: CampaignResult[] = campaign.claim.phones.map((phone) => ({ phone, error: 'Sending was interrupted, so this was not sent again' }));
  const { claim: _gone, ...rest } = campaign;
  const next: Campaign = { ...rest, results: [...campaign.results, ...lost], failed: campaign.failed + lost.length };
  return { ...crm, campaigns: crm.campaigns.map((c) => (c.id === id ? next : c)) };
}

/** Takes the next batch for one run. Done inside one change of the book, so two runs can never take the same person. */
export function claimBatch(crm: CrmFile, id: string, cap: number, now: number): CampaignBatchPlan {
  const settled = dropStaleClaim(crm, id, now);
  const campaign = campaignById(settled, id);
  const refuse = (next: CrmFile, problem: CampaignBatchPlan['problem'], skipped = 0, remaining = 0): CampaignBatchPlan => ({ crm: next, recipients: [], skipped, remaining, problem });
  if (campaign.claim) return refuse(settled, 'busy');
  const room = Math.max(0, bulkLeft(settled, cap, now) - claimedNow(settled, now));
  const plan = nextRecipients(settled, campaign, room);
  const put = (next: Campaign): CrmFile => ({ ...settled, campaigns: settled.campaigns.map((c) => (c.id === id ? next : c)) });
  const startedAt = campaign.startedAt ?? new Date(now).toISOString();
  if (plan.recipients.length === 0) {
    if (room === 0 && plan.remaining > 0) return refuse(put({ ...campaign, startedAt, status: 'sending' }), 'limit', plan.skipped, plan.remaining);
    // A campaign with results has reached everyone it can, so it is finished.
    return refuse(campaign.results.length > 0 ? put({ ...campaign, status: 'done' }) : settled, 'nobody', plan.skipped);
  }
  const claimed = put({ ...campaign, startedAt, status: 'sending', claim: { phones: plan.recipients.map((c) => c.phone), at: new Date(now).toISOString() } });
  return { crm: claimed, ...plan, problem: null };
}

/** Gives back a batch that nothing was sent from (the access token stopped working), leaving the campaign as it was before. */
export function releaseClaim(crm: CrmFile, before: Campaign): CrmFile {
  return {
    ...crm,
    campaigns: crm.campaigns.map((c) => {
      if (c.id !== before.id) return c;
      const { claim: _released, startedAt: _started, ...rest } = c;
      return { ...rest, status: before.status, ...(before.startedAt ? { startedAt: before.startedAt } : {}) };
    }),
  };
}

const DELIVERY_RANK: Readonly<Record<'sent' | DeliveryState, number>> = { sent: 0, failed: 1, delivered: 2, read: 3 };

/** The further of two things known about a message: a failure beats "sent", and a delivery or a read beats a failure. */
export function furthestDelivery(a: 'sent' | DeliveryState | undefined, b: 'sent' | DeliveryState | undefined): 'sent' | DeliveryState {
  const left = a ?? 'sent';
  const right = b ?? 'sent';
  return DELIVERY_RANK[right] > DELIVERY_RANK[left] ? right : left;
}

export interface DeliveryUpdate {
  id: string;
  status: 'sent' | DeliveryState;
  error?: string;
  errorCode?: number;
}

/** Keeps Meta's delivery updates on the campaign results they belong to. `changed` is false when none did. */
export function recordDeliveries(crm: CrmFile, updates: readonly DeliveryUpdate[]): { crm: CrmFile; changed: boolean } {
  const byId = new Map<string, DeliveryUpdate>();
  for (const update of updates) {
    const known = byId.get(update.id);
    if (!known || furthestDelivery(known.status, update.status) !== known.status) byId.set(update.id, update);
  }
  let changed = false;
  const campaigns = crm.campaigns.map((c) => {
    let touched = false;
    const results = c.results.map((r) => {
      const update = r.messageId ? byId.get(r.messageId) : undefined;
      if (!update) return r;
      const status = furthestDelivery(r.status, update.status);
      if (status === 'sent' || status === r.status) return r;
      touched = true;
      const { deliveryError: _error, code: _code, ...rest } = r;
      return { ...rest, status, ...(status === 'failed' && update.error ? { deliveryError: update.error } : {}), ...(status === 'failed' && update.errorCode !== undefined ? { code: update.errorCode } : {}) };
    });
    if (!touched) return c;
    changed = true;
    return { ...c, results };
  });
  return changed ? { crm: { ...crm, campaigns }, changed } : { crm, changed };
}

/** Marks a campaign finished without sending anything more (nobody is left to reach). */
export const closeCampaign = (crm: CrmFile, id: string): CrmFile => ({ ...crm, campaigns: crm.campaigns.map((c) => (c.id === id ? { ...c, status: 'done' } : c)) });

export function deleteCampaign(crm: CrmFile, id: unknown): CrmFile {
  const campaign = campaignById(crm, id);
  return { ...crm, campaigns: crm.campaigns.filter((c) => c.id !== campaign.id) };
}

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
export const dueCampaigns = (crm: CrmFile, now: number): Campaign[] =>
  crm.campaigns.filter((c) => c.status !== 'done' && ((c.status === 'sending' && c.startedAt !== undefined) || (c.scheduledAt !== undefined && Date.parse(c.scheduledAt) <= now)));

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
