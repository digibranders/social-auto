/**
 * WhatsApp Business Platform (Cloud API): what Meta sends us, what we keep, and what we send back.
 *
 * Meta posts every incoming message and every delivery update to one webhook (api/webhooks/whatsapp.ts). Meta retries a post
 * that was not answered with 200 and may repeat one, so everything here is safe to apply twice.
 *
 * Slice 1 is one number, set in the environment (WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN), and one shared list of messages.
 * Numbers that belong to a client (stored encrypted, like channels) come with the customer-connect step, not here.
 */

import { clickBase, EXAMPLE_CODE } from './whatsapp-clicks.js';
import { createComponents, NAMED_VARIABLE, sendComponents, trackedButtons, urlHasVariable, variablesIn, type CardButton, type SendExtras, type TemplateCard, type TemplateCta, type TemplateShape } from './whatsapp-template-shape.js';
import { refuseBlocked } from './whatsapp-block-guard.js';

export const MAX_STORED_MESSAGES = 1000;
/** WhatsApp's own limit for the body of a text message. */
export const MAX_TEXT_LENGTH = 4096;
/** Meta allows free-form replies only for 24 hours after the customer last wrote; after that only an approved template. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The queue (lib/in-turn.ts) every read-change-save of the messages file waits in. */
export const WHATSAPP_TURN = 'whatsapp:messages';

export type MessageDirection = 'in' | 'out';
export type DeliveryStatus = 'sent' | 'delivered' | 'read' | 'failed';
const STATUSES: readonly DeliveryStatus[] = ['sent', 'delivered', 'read', 'failed'];

/** The file a message carries. Meta keeps it for 7 days under this id (lib/whatsapp-media.ts). */
export interface MediaRef {
  id: string;
  /** The bare type, such as image/jpeg. */
  mime: string;
  /** A document's file name. */
  name?: string;
}

const MEDIA_TYPES: ReadonlySet<string> = new Set(['image', 'audio', 'video', 'document', 'sticker']);

function readMedia(raw: unknown, nameKey: 'filename' | 'name', mimeKey: 'mime_type' | 'mime'): MediaRef | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw['id']);
  if (!id || !/^\d{1,40}$/.test(id)) return null;
  const mime = (asString(raw[mimeKey]) ?? '').split(';')[0]!.trim().toLowerCase() || 'application/octet-stream';
  const name = asString(raw[nameKey]);
  return { id, mime, ...(name ? { name: name.slice(0, 200) } : {}) };
}

export interface WhatsAppMessage {
  /** Meta's message id (a "wamid.…" string). */
  id: string;
  direction: MessageDirection;
  /** The other side: the customer's number (digits) or, when WhatsApp hides the number, their business-scoped user id. */
  contact: string;
  /** Their WhatsApp profile name on a message of theirs; on one of ours, the name on the order it was about. */
  contactName?: string;
  type: string;
  text: string;
  /** ISO time. */
  at: string;
  phoneNumberId: string;
  /** Messages we sent only. */
  status?: DeliveryStatus;
  error?: string;
  /** Meta's number for the error above, when it gave one. */
  errorCode?: number;
  /** A message of theirs only: the id of our message it answered (a tap on a template's quick-reply button comes back this way). */
  replyTo?: string;
  /** The campaign code the customer's message carried, such as `ref:SPRING1` in a prefilled message. */
  ref?: string;
  media?: MediaRef;
}

export interface WhatsAppFile {
  messages: WhatsAppMessage[];
}

export const EMPTY_WHATSAPP: WhatsAppFile = { messages: [] };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asString = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

const CONTACT = /^[A-Za-z0-9._:-]{1,64}$/;
const PHONE = /^[1-9]\d{6,14}$/;
const REF = /\bref[:#]\s*([A-Z0-9]{3,12})\b/i;

/** The campaign code in a message, upper-cased: `ref:SPRING1` or `ref#spring1`. Null when there is none. */
export function extractRef(text: string): string | null {
  const match = REF.exec(text);
  return match ? (match[1] as string).toUpperCase() : null;
}

/** A number WhatsApp can be sent to: digits only, with the country code and no leading zero or plus. */
export const isSendableNumber = (value: string): boolean => PHONE.test(value);

export function parseWhatsAppFile(raw: unknown): WhatsAppFile {
  if (!isRecord(raw) || !Array.isArray(raw['messages'])) throw new Error('whatsapp.json: "messages" must be an array');
  const messages = raw['messages'].map((entry, index): WhatsAppMessage => {
    const where = `whatsapp.json: messages[${index}]`;
    if (!isRecord(entry)) throw new Error(`${where} must be an object`);
    const id = asString(entry['id']);
    const contact = asString(entry['contact']);
    const phoneNumberId = asString(entry['phoneNumberId']);
    const type = asString(entry['type']);
    const at = asString(entry['at']);
    if (!id || !contact || !phoneNumberId || !type || !at) throw new Error(`${where} needs id, contact, phoneNumberId, type and at`);
    if (!CONTACT.test(contact)) throw new Error(`${where}: contact is not valid`);
    if (Number.isNaN(Date.parse(at))) throw new Error(`${where}: "at" is not a date`);
    const direction = entry['direction'];
    if (direction !== 'in' && direction !== 'out') throw new Error(`${where}: direction must be "in" or "out"`);
    if (typeof entry['text'] !== 'string') throw new Error(`${where}: text must be a string`);
    const status = entry['status'];
    if (status !== undefined && !STATUSES.includes(status as DeliveryStatus)) throw new Error(`${where}: status is not valid`);
    const contactName = asString(entry['contactName']);
    const error = asString(entry['error']);
    const errorCode = typeof entry['errorCode'] === 'number' && Number.isInteger(entry['errorCode']) ? entry['errorCode'] : null;
    const replyTo = asString(entry['replyTo']);
    const ref = asString(entry['ref']);
    const media = readMedia(entry['media'], 'name', 'mime');
    return {
      id,
      direction,
      contact,
      type,
      text: entry['text'].slice(0, MAX_TEXT_LENGTH),
      at,
      phoneNumberId,
      ...(contactName ? { contactName } : {}),
      ...(status ? { status: status as DeliveryStatus } : {}),
      ...(error ? { error } : {}),
      ...(errorCode !== null ? { errorCode } : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(ref ? { ref } : {}),
      ...(media ? { media } : {}),
    };
  });
  return { messages };
}

export interface IncomingMessage {
  id: string;
  from: string;
  name?: string;
  type: string;
  text: string;
  at: string;
  phoneNumberId: string;
  media?: MediaRef;
  /** A place the person shared. */
  location?: { latitude: number; longitude: number };
  /** The id of our message this one answers, when WhatsApp says so. */
  replyTo?: string;
  /** It was written after tapping a click-to-WhatsApp ad. */
  fromAd?: true;
  /** The id of that ad, as Meta's referral gives it. */
  adId?: string;
}

export interface StatusUpdate {
  id: string;
  status: DeliveryStatus;
  at: string;
  recipient: string;
  phoneNumberId: string;
  error?: string;
  errorCode?: number;
}

/** A message that is not new to the business: shared chat history, or one the owner typed on the phone. It is kept in the chat, and starts no automation. */
export interface SyncedMessage {
  id: string;
  direction: MessageDirection;
  contact: string;
  type: string;
  text: string;
  at: string;
  phoneNumberId: string;
  status?: DeliveryStatus;
}

/** The owner edited or deleted one of their own messages on the phone: the kept message's words change. */
export interface MessageEdit {
  id: string;
  text: string;
}

export interface WebhookEvents {
  messages: IncomingMessage[];
  statuses: StatusUpdate[];
  /** Shared chat history and messages typed on the phone (a number connected through the WhatsApp Business app). */
  synced?: SyncedMessage[];
  edits?: MessageEdit[];
}

const isoFromSeconds = (value: unknown, fallback: number): string => {
  const seconds = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
  return new Date(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : fallback).toISOString();
};

/** The words to show for a message: its text, a button's label, or a short note for pictures, voice notes and the like. */
function textOf(message: Record<string, unknown>, type: string): string {
  if (type === 'text') return asString(isRecord(message['text']) ? message['text']['body'] : null) ?? '';
  if (type === 'button') return asString(isRecord(message['button']) ? message['button']['text'] : null) ?? '[button]';
  if (type === 'interactive' && isRecord(message['interactive'])) {
    const reply = message['interactive']['button_reply'] ?? message['interactive']['list_reply'];
    return asString(isRecord(reply) ? reply['title'] : null) ?? '[reply]';
  }
  const media = message[type];
  const caption = asString(isRecord(media) ? media['caption'] : null);
  return caption ? `[${type}] ${caption}` : `[${type}]`;
}

function readLocation(raw: unknown): { latitude: number; longitude: number } | null {
  if (!isRecord(raw)) return null;
  const { latitude, longitude } = raw;
  return typeof latitude === 'number' && typeof longitude === 'number' && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? { latitude, longitude } : null;
}

/** Meta's note that the person came from a Click-to-WhatsApp ad. */
function adOf(referral: unknown): { fromAd?: true; adId?: string } {
  if (!isRecord(referral) || referral['source_type'] !== 'ad') return {};
  const id = referral['source_id'];
  return { fromAd: true, ...(typeof id === 'string' && /^\d{1,30}$/.test(id) ? { adId: id } : {}) };
}

const digitsOf = (value: unknown): string => (typeof value === 'string' ? value.replace(/\D/g, '') : '');

/** Meta's word for a shared message's state, as ours. */
const HISTORY_STATUS: Record<string, DeliveryStatus> = { SENT: 'sent', DELIVERED: 'delivered', READ: 'read', PLAYED: 'read', ERROR: 'failed' };

/** Messages the owner sent from the WhatsApp Business app or a linked device (smb_message_echoes), and their edits and deletions. */
function readEchoes(value: Record<string, unknown>, phoneNumberId: string, now: number, events: WebhookEvents): void {
  for (const raw of asArray(value['message_echoes'])) {
    if (!isRecord(raw)) continue;
    const id = asString(raw['id']);
    const type = asString(raw['type']);
    if (!id || !type) continue;
    if (type === 'revoke' && isRecord(raw['revoke'])) {
      const original = asString(raw['revoke']['original_message_id']);
      if (original) (events.edits ??= []).push({ id: original, text: '[message deleted]' });
      continue;
    }
    if (type === 'edit' && isRecord(raw['edit'])) {
      const original = asString(raw['edit']['original_message_id']);
      const inner = isRecord(raw['edit']['message']) ? raw['edit']['message'] : null;
      const innerType = inner ? asString(inner['type']) : null;
      if (original && inner && innerType) (events.edits ??= []).push({ id: original, text: textOf(inner, innerType).slice(0, MAX_TEXT_LENGTH) });
      continue;
    }
    const contact = digitsOf(raw['to']) || asString(raw['to_user_id']) || '';
    if (!CONTACT.test(contact)) continue;
    (events.synced ??= []).push({ id, direction: 'out', contact, type, text: textOf(raw, type).slice(0, MAX_TEXT_LENGTH), at: isoFromSeconds(raw['timestamp'], now), phoneNumberId, status: 'sent' });
  }
}

/** Chat history the owner chose to share (history). A decline arrives as an error and gives nothing. */
function readHistory(value: Record<string, unknown>, phoneNumberId: string, now: number, events: WebhookEvents): void {
  const businessNumber = digitsOf(isRecord(value['metadata']) ? value['metadata']['display_phone_number'] : null);
  for (const chunk of asArray(value['history'])) {
    if (!isRecord(chunk)) continue;
    for (const thread of asArray(chunk['threads'])) {
      if (!isRecord(thread)) continue;
      const context = isRecord(thread['context']) ? thread['context'] : {};
      const threadContact = digitsOf(thread['id']) || digitsOf(context['wa_id']) || asString(context['user_id']) || '';
      for (const raw of asArray(thread['messages'])) {
        if (!isRecord(raw)) continue;
        const id = asString(raw['id']);
        const type = asString(raw['type']);
        if (!id || !type) continue;
        const fromUser = asString(raw['from_user_id']);
        const fromNumber = digitsOf(raw['from']);
        if (typeof raw['from'] === 'string' && fromNumber === '' && fromUser === null) continue;
        const outgoing = fromUser === null && businessNumber !== '' && fromNumber === businessNumber;
        const contact = outgoing ? threadContact : fromNumber || fromUser || threadContact;
        if (!CONTACT.test(contact)) continue;
        const state = isRecord(raw['history_context']) ? asString(raw['history_context']['status']) : null;
        const status = outgoing && state ? HISTORY_STATUS[state] : undefined;
        (events.synced ??= []).push({
          id,
          direction: outgoing ? 'out' : 'in',
          contact,
          type,
          text: (type === 'media_placeholder' ? '[media]' : textOf(raw, type)).slice(0, MAX_TEXT_LENGTH),
          at: isoFromSeconds(raw['timestamp'], now),
          phoneNumberId,
          ...(status ? { status } : {}),
        });
      }
    }
  }
}

/** Everything useful in one webhook post. Anything that is not a WhatsApp messages post gives nothing. */
export function parseWhatsAppWebhook(payload: unknown, now: number): WebhookEvents {
  const events: WebhookEvents = { messages: [], statuses: [] };
  if (!isRecord(payload) || payload['object'] !== 'whatsapp_business_account') return events;
  for (const entry of asArray(payload['entry'])) {
    if (!isRecord(entry)) continue;
    for (const change of asArray(entry['changes'])) {
      if (!isRecord(change) || !isRecord(change['value'])) continue;
      const value = change['value'];
      const phoneNumberId = asString(isRecord(value['metadata']) ? value['metadata']['phone_number_id'] : null);
      if (!phoneNumberId) continue;
      if (change['field'] === 'smb_message_echoes') {
        readEchoes(value, phoneNumberId, now, events);
        continue;
      }
      if (change['field'] === 'history') {
        readHistory(value, phoneNumberId, now, events);
        continue;
      }
      if (change['field'] !== 'messages') continue;

      const names = new Map<string, string>();
      for (const contact of asArray(value['contacts'])) {
        if (!isRecord(contact)) continue;
        const id = asString(contact['wa_id']) ?? asString(contact['user_id']);
        const name = asString(isRecord(contact['profile']) ? contact['profile']['name'] : null);
        if (id && name) names.set(id, name);
      }

      for (const raw of asArray(value['messages'])) {
        if (!isRecord(raw)) continue;
        const id = asString(raw['id']);
        const from = asString(raw['from']) ?? asString(raw['from_user_id']);
        const type = asString(raw['type']);
        if (!id || !from || !type || !CONTACT.test(from)) continue;
        const name = names.get(from) ?? (names.size === 1 ? [...names.values()][0] : undefined);
        const media = MEDIA_TYPES.has(type) ? readMedia(raw[type], 'filename', 'mime_type') : null;
        const replyTo = asString(isRecord(raw['context']) ? raw['context']['id'] : null);
        const location = type === 'location' ? readLocation(raw['location']) : null;
        events.messages.push({
          id,
          from,
          type,
          text: textOf(raw, type).slice(0, MAX_TEXT_LENGTH),
          at: isoFromSeconds(raw['timestamp'], now),
          phoneNumberId,
          ...(name ? { name } : {}),
          ...(media ? { media } : {}),
          ...(location ? { location } : {}),
          ...(replyTo ? { replyTo } : {}),
          ...adOf(raw['referral']),
        });
      }

      for (const raw of asArray(value['statuses'])) {
        if (!isRecord(raw)) continue;
        const id = asString(raw['id']);
        const status = raw['status'];
        const recipient = asString(raw['recipient_id']) ?? asString(raw['recipient_user_id']) ?? '';
        if (!id || !STATUSES.includes(status as DeliveryStatus)) continue;
        const firstError = asArray(raw['errors']).find(isRecord);
        const error = firstError ? (asString(firstError['title']) ?? asString(firstError['message'])) : null;
        const errorCode = firstError && typeof firstError['code'] === 'number' && Number.isInteger(firstError['code']) ? firstError['code'] : null;
        events.statuses.push({
          id,
          status: status as DeliveryStatus,
          at: isoFromSeconds(raw['timestamp'], now),
          recipient,
          phoneNumberId,
          ...(error ? { error: error.slice(0, 300) } : {}),
          ...(errorCode !== null ? { errorCode } : {}),
        });
      }
    }
  }
  return events;
}

const RANK: Record<DeliveryStatus, number> = { sent: 1, delivered: 2, read: 3, failed: 0 };

/** Statuses can arrive out of order, so one only ever moves a message forward: sent, delivered, read. A failure counts only for a message that has not been delivered. */
function improves(current: DeliveryStatus | undefined, next: DeliveryStatus): boolean {
  if (current === 'failed') return false;
  if (next === 'failed') return current === undefined || current === 'sent';
  return RANK[next] > (current === undefined ? 0 : RANK[current]);
}

export interface Applied {
  file: WhatsAppFile;
  added: number;
  updated: number;
}

/** Adds the new incoming messages and moves our sent messages' statuses forward. A message already kept is left alone, so a repeated post changes nothing. */
export function applyEvents(file: WhatsAppFile, events: WebhookEvents): Applied {
  const known = new Set(file.messages.map((m) => m.id));
  let added = 0;
  let updated = 0;
  const fresh: WhatsAppMessage[] = [];
  for (const event of events.messages) {
    if (known.has(event.id)) continue;
    known.add(event.id);
    const ref = extractRef(event.text);
    fresh.push({
      id: event.id,
      direction: 'in',
      contact: event.from,
      type: event.type,
      text: event.text,
      at: event.at,
      phoneNumberId: event.phoneNumberId,
      ...(event.name ? { contactName: event.name } : {}),
      ...(ref ? { ref } : {}),
      ...(event.media ? { media: event.media } : {}),
      ...(event.replyTo ? { replyTo: event.replyTo } : {}),
    });
    added++;
  }
  for (const event of events.synced ?? []) {
    if (known.has(event.id)) continue;
    known.add(event.id);
    fresh.push({ id: event.id, direction: event.direction, contact: event.contact, type: event.type, text: event.text, at: event.at, phoneNumberId: event.phoneNumberId, ...(event.status ? { status: event.status } : {}) });
    added++;
  }
  const edits = new Map((events.edits ?? []).map((edit) => [edit.id, edit.text]));
  const messages = file.messages.map((message) => {
    const edited = edits.get(message.id);
    if (edited !== undefined && edited !== message.text) {
      updated++;
      message = { ...message, text: edited };
    }
    if (message.direction !== 'out') return message;
    let next = message;
    for (const update of events.statuses) {
      if (update.id !== message.id || !improves(next.status, update.status)) continue;
      next = { ...next, status: update.status, ...(update.error ? { error: update.error } : {}), ...(update.errorCode !== undefined ? { errorCode: update.errorCode } : {}) };
      updated++;
    }
    return next;
  });
  return { file: { messages: keepNewest([...messages, ...fresh]) }, added, updated };
}

/** Adds a message we just sent. */
export function addSent(file: WhatsAppFile, message: WhatsAppMessage): WhatsAppFile {
  return file.messages.some((m) => m.id === message.id) ? file : { messages: keepNewest([...file.messages, message]) };
}

/**
 * Adds a message that could not be sent, so the chat does not look answered. A waiting run is retried by the timer, so the same
 * failure is kept once: nothing is added while the last thing for this person is that same message, already failed.
 */
export function addFailed(file: WhatsAppFile, message: WhatsAppMessage): WhatsAppFile {
  const last = file.messages.findLast((m) => m.contact === message.contact && m.phoneNumberId === message.phoneNumberId);
  return last?.direction === 'out' && last.status === 'failed' && last.text === message.text ? file : addSent(file, message);
}

/** The newest messages of each number: one busy client must not push another's history out. */
function keepNewest(messages: WhatsAppMessage[]): WhatsAppMessage[] {
  const held = new Map<string, number>();
  return [...messages]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .reverse()
    .filter((m) => {
      const count = (held.get(m.phoneNumberId) ?? 0) + 1;
      held.set(m.phoneNumberId, count);
      return count <= MAX_STORED_MESSAGES;
    })
    .reverse();
}

export interface Conversation {
  contact: string;
  name: string | null;
  last: WhatsAppMessage;
  /** When the customer last wrote to us, or null if they never did. */
  lastInboundAt: string | null;
  /** Whether a free-form reply is allowed now (the customer wrote in the last 24 hours). */
  windowOpen: boolean;
  /** Milliseconds left in that window, or 0. */
  windowLeftMs: number;
}

export function windowLeftMs(file: WhatsAppFile, contact: string, now: number): number {
  let latest = 0;
  for (const m of file.messages) {
    if (m.direction === 'in' && m.contact === contact) latest = Math.max(latest, Date.parse(m.at));
  }
  return Math.max(0, latest + SERVICE_WINDOW_MS - now);
}

/** The name the business saved for a person wins over the one their WhatsApp profile sends. */
export const withSavedNames = <T extends { contact: string; name: string | null }>(list: readonly T[], contacts: readonly { phone: string; name?: string | undefined }[]): T[] => {
  const saved = new Map(contacts.flatMap((c): [string, string][] => (c.name ? [[c.phone, c.name]] : [])));
  return list.map((c) => ({ ...c, name: saved.get(c.contact) ?? c.name }));
};

/** One entry for each person we have talked to, the most recently active first. */
export function conversations(file: WhatsAppFile, now: number): Conversation[] {
  const byContact = new Map<string, WhatsAppMessage[]>();
  for (const m of file.messages) byContact.set(m.contact, [...(byContact.get(m.contact) ?? []), m]);
  return [...byContact.entries()]
    .map(([contact, list]): Conversation => {
      const last = list[list.length - 1] as WhatsAppMessage;
      const inbound = list.filter((m) => m.direction === 'in');
      const left = windowLeftMs(file, contact, now);
      return {
        contact,
        // The name from their own WhatsApp profile, or the one on their order when they have not written.
        name: [...inbound].reverse().find((m) => m.contactName)?.contactName ?? [...list].reverse().find((m) => m.contactName)?.contactName ?? null,
        last,
        lastInboundAt: inbound.length ? (inbound[inbound.length - 1] as WhatsAppMessage).at : null,
        windowOpen: left > 0,
        windowLeftMs: left,
      };
    })
    .sort((a, b) => Date.parse(b.last.at) - Date.parse(a.last.at));
}

export interface LeadCount {
  ref: string;
  /** Messages that carried the code. */
  messages: number;
  /** Different people who sent one. */
  people: number;
  firstAt: string;
  lastAt: string;
}

/** How many messages and people each campaign code brought, from the messages kept (the newest 1000). */
export function leadCounts(file: WhatsAppFile): LeadCount[] {
  const groups = new Map<string, { messages: number; people: Set<string>; firstAt: string; lastAt: string }>();
  for (const m of file.messages) {
    if (m.direction !== 'in' || !m.ref) continue;
    const group = groups.get(m.ref) ?? { messages: 0, people: new Set<string>(), firstAt: m.at, lastAt: m.at };
    group.messages++;
    group.people.add(m.contact);
    if (Date.parse(m.at) < Date.parse(group.firstAt)) group.firstAt = m.at;
    if (Date.parse(m.at) > Date.parse(group.lastAt)) group.lastAt = m.at;
    groups.set(m.ref, group);
  }
  return [...groups.entries()]
    .map(([ref, g]): LeadCount => ({ ref, messages: g.messages, people: g.people.size, firstAt: g.firstAt, lastAt: g.lastAt }))
    .sort((a, b) => b.messages - a.messages || a.ref.localeCompare(b.ref));
}

export interface WhatsAppConfig {
  phoneNumberId: string;
  token: string;
  wabaId?: string;
}

/** The number to send from, from the environment; null when it is not set up. */
export function whatsappConfig(env: NodeJS.ProcessEnv = process.env): WhatsAppConfig | null {
  const phoneNumberId = env['WHATSAPP_PHONE_NUMBER_ID']?.trim();
  const token = env['WHATSAPP_ACCESS_TOKEN']?.trim();
  if (!phoneNumberId || !token) return null;
  const wabaId = env['WHATSAPP_WABA_ID']?.trim();
  return { phoneNumberId, token, ...(wabaId ? { wabaId } : {}) };
}

/** The Graph API address. The environment can point it at a pretend Meta for local testing. */
export const whatsappGraph = (): string => `${process.env['WHATSAPP_GRAPH_URL'] ?? 'https://graph.facebook.com'}/v23.0`;

export class WhatsAppApiError extends Error {
  /** What Meta said, short enough to show under a message in the chat. */
  readonly reason: string;
  /** Meta's number for the error (such as 131026), or null when it gave none. */
  readonly code: number | null;

  constructor(step: string, detail: string) {
    super(`WhatsApp ${step} failed: ${detail.slice(0, 400)}`);
    this.name = 'WhatsAppApiError';
    this.reason = reasonOf(detail);
    this.code = codeOf(detail);
  }
}

/** The numeric `code` of Meta's error object, or null. */
function codeOf(detail: string): number | null {
  try {
    const parsed: unknown = JSON.parse(detail);
    return isRecord(parsed) && typeof parsed['code'] === 'number' && Number.isInteger(parsed['code']) ? parsed['code'] : null;
  } catch {
    return null;
  }
}

/** Meta's error object as one line (its message and details); a plain sentence of ours is kept as it is. */
function reasonOf(detail: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(detail);
  } catch {
    return detail.slice(0, 300);
  }
  if (!isRecord(parsed)) return 'WhatsApp refused it.';
  const data = parsed['error_data'];
  const said = [asString(parsed['message']), isRecord(data) ? asString(data['details']) : null].filter(Boolean).join(': ');
  return said ? said.slice(0, 300) : 'WhatsApp refused it.';
}

/** Meta answers a token that has expired, been revoked or is wrong with code 190. */
export const isTokenError = (error: unknown): boolean => error instanceof WhatsAppApiError && /"code"\s*:\s*190\b/.test(error.message);

/** Why a send did not work, in words for the person reading the chat. A lost connection is not a refusal: Meta may still have taken the message. */
export function sendFailureReason(error: unknown): string {
  if (isTokenError(error)) return 'The WhatsApp access token has expired or is no longer valid.';
  if (error instanceof WhatsAppApiError) return error.reason;
  if (error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError')) return 'No answer from WhatsApp, so it may not have been sent.';
  return error instanceof Error ? error.message.slice(0, 300) : 'It could not be sent.';
}

export const TOKEN_EXPIRED_MESSAGE =
  'The WhatsApp access token has expired or is no longer valid. Make a new one (Meta Business Settings, System users, Generate token), put it in WHATSAPP_ACCESS_TOKEN on the server and restart the publisher. Nothing was sent.';

/** One Graph call. The token travels in a header, never in the address, so it cannot end up in a log line. */
async function graph(step: string, config: WhatsAppConfig, path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  if (path.endsWith('/messages')) await refuseBlocked(config.phoneNumberId, init.body);
  const response = await fetch(`${whatsappGraph()}${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${config.token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || body['error']) throw new WhatsAppApiError(step, JSON.stringify(body['error'] ?? body).split(config.token).join('[token]'));
  return body;
}

/** Sends any other free-form message (list, file, place), as the fields Meta takes for it. Returns Meta's message id. */
export async function sendFreeForm(config: WhatsAppConfig, to: string, step: string, message: Record<string, unknown>): Promise<string> {
  if (!isSendableNumber(to)) throw new Error('The number must be digits only with the country code, such as 919800000000');
  const answer = await graph(step, config, `/${config.phoneNumberId}/messages`, { method: 'POST', body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, ...message }) });
  const id = asString(asArray(answer['messages']).map((m) => (isRecord(m) ? m['id'] : null)).find((v) => typeof v === 'string'));
  if (!id) throw new WhatsAppApiError(step, 'Meta did not return a message id');
  return id;
}

/** Sends a free-form text. WhatsApp only takes it inside the customer's 24-hour window; the caller checks that first. Returns Meta's message id. */
export async function sendText(config: WhatsAppConfig, to: string, body: string): Promise<string> {
  if (!isSendableNumber(to)) throw new Error('The number must be digits only with the country code, such as 919800000000');
  const text = body.trim();
  if (!text) throw new Error('The message is empty');
  if (text.length > MAX_TEXT_LENGTH) throw new Error(`The message is too long (the limit is ${MAX_TEXT_LENGTH} characters)`);
  const answer = await graph('send message', config, `/${config.phoneNumberId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body: text, preview_url: false } }),
  });
  const id = asString(asArray(answer['messages']).map((m) => (isRecord(m) ? m['id'] : null)).find((v) => typeof v === 'string'));
  if (!id) throw new WhatsAppApiError('send message', 'Meta did not return a message id');
  return id;
}

/** Marks their message as read and shows "typing..." under our name, until we answer or 25 seconds have passed. */
export async function showTyping(config: WhatsAppConfig, messageId: string): Promise<void> {
  await graph('show typing', config, `/${config.phoneNumberId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: messageId, typing_indicator: { type: 'text' } }),
  });
}

/** The file types a person may send from the inbox, and the kind of message each one is. */
const SENDABLE_FILES: Readonly<Record<string, 'image' | 'video' | 'audio' | 'document'>> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'video/mp4': 'video',
  'video/3gpp': 'video',
  'audio/ogg': 'audio',
  'audio/mpeg': 'audio',
  'audio/mp4': 'audio',
  'audio/aac': 'audio',
  'audio/amr': 'audio',
  'application/pdf': 'document',
  'text/plain': 'document',
  'application/msword': 'document',
  'application/vnd.ms-excel': 'document',
  'application/vnd.ms-powerpoint': 'document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'document',
};
/** Our own limit, under what the server reads in one request; Meta allows more for some kinds. */
export const MAX_SEND_FILE_BYTES = 5 * 1024 * 1024;
/** WhatsApp's limit for a video. */
export const MAX_SEND_VIDEO_BYTES = 16 * 1024 * 1024;
export const MAX_CAPTION_LENGTH = 1024;

export const fileKindOf = (mime: string): 'image' | 'video' | 'audio' | 'document' | null => (Object.hasOwn(SENDABLE_FILES, mime) ? (SENDABLE_FILES[mime] ?? null) : null);

/** Gives Meta a file to send and returns its media id. */
export async function uploadMedia(config: WhatsAppConfig, file: Blob, name: string): Promise<string> {
  const form = new FormData();
  form.set('messaging_product', 'whatsapp');
  form.set('type', file.type);
  form.set('file', file, name);
  // Not through graph(): the form brings its own content type.
  const response = await fetch(`${whatsappGraph()}/${config.phoneNumberId}/media`, { method: 'POST', headers: { Authorization: `Bearer ${config.token}` }, body: form, signal: AbortSignal.timeout(60_000) });
  const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || answer['error']) throw new WhatsAppApiError('upload file', JSON.stringify(answer['error'] ?? answer).split(config.token).join('[token]'));
  const id = asString(answer['id']);
  if (!id) throw new WhatsAppApiError('upload file', 'Meta did not return a media id');
  return id;
}

export interface NumberInfo {
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
  status: string | null;
  /** How many different people Meta lets this number start a conversation with in a day, as a tier such as TIER_250. */
  messagingLimit: string | null;
  nameStatus: string | null;
  codeVerification: string | null;
  accountReview: string | null;
  businessVerification: string | null;
}

/** What Meta says about our number (name, quality, limit, whether it is connected) and the standing of its business account. */
export async function describeNumber(config: WhatsAppConfig): Promise<NumberInfo> {
  const params = new URLSearchParams({ fields: 'display_phone_number,verified_name,quality_rating,status,messaging_limit_tier,name_status,code_verification_status' });
  const body = await graph('read number', config, `/${config.phoneNumberId}?${params}`);
  // The account's standing is extra: if it cannot be read, the number is still described.
  const account = config.wabaId
    ? await graph('read account', config, `/${config.wabaId}?${new URLSearchParams({ fields: 'account_review_status,business_verification_status' })}`).catch((error: unknown): Record<string, unknown> => {
        console.error(`whatsapp: could not read the business account: ${error instanceof Error ? error.message : String(error)}`);
        return {};
      })
    : {};
  return {
    displayPhoneNumber: asString(body['display_phone_number']),
    verifiedName: asString(body['verified_name']),
    qualityRating: asString(body['quality_rating']),
    status: asString(body['status']),
    messagingLimit: asString(body['messaging_limit_tier']),
    nameStatus: asString(body['name_status']),
    codeVerification: asString(body['code_verification_status']),
    accountReview: asString(account['account_review_status']),
    businessVerification: asString(account['business_verification_status']),
  };
}

/** What a template needs to be sent to Meta for review. */
export interface TemplateSubmission extends TemplateShape {
  name: string;
  language: string;
  category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
  examples: string[];
  headerExample?: string;
}

const businessAccount = (config: WhatsAppConfig, step: string): string => {
  if (!config.wabaId) throw new WhatsAppApiError(step, 'the business account id is not set');
  return config.wabaId;
};

/** The template as Meta is to hold it: a button that counts clicks carries our address, ending in the {{1}} each send fills with its code. */
export function forMeta<T extends TemplateShape>(shape: T): T {
  if (!trackedButtons(shape).length) return shape;
  const base = clickBase();
  if (!base) throw new Error('Counting clicks is not set up on this server (PUBLIC_ORIGIN).');
  return { ...shape, ctas: shape.ctas?.map((cta): TemplateCta => (cta.type === 'url' && cta.track ? { type: 'url', text: cta.text, url: `${base}{{1}}`, example: EXAMPLE_CODE } : cta)) };
}

/** Sends a template to Meta for review (needs the business account id). Returns Meta's status for it, usually PENDING, and its id there. */
export async function submitTemplate(config: WhatsAppConfig, template: TemplateSubmission): Promise<{ status: string; metaId: string | null }> {
  const answer = await graph('submit template', config, `/${businessAccount(config, 'submit template')}/message_templates`, {
    method: 'POST',
    body: JSON.stringify({
      name: template.name,
      language: template.language,
      category: template.category,
      ...(template.parameterFormat === 'named' ? { parameter_format: 'NAMED' } : {}),
      ...(template.ttlSeconds ? { message_send_ttl_seconds: template.ttlSeconds } : {}),
      components: createComponents(forMeta(template), template.examples, template.headerExample),
    }),
  });
  return { status: asString(answer['status']) ?? 'PENDING', metaId: asString(answer['id']) };
}

/**
 * Changes a template Meta already holds, which sends it for review again. Meta takes no new name or language, and no new category for an
 * approved one (`keepCategory`).
 */
export async function editTemplate(config: WhatsAppConfig, metaId: string, template: TemplateSubmission, keepCategory: boolean): Promise<void> {
  await graph('edit template', config, `/${encodeURIComponent(metaId)}`, {
    method: 'POST',
    body: JSON.stringify({
      ...(keepCategory ? {} : { category: template.category }),
      ...(template.parameterFormat === 'named' ? { parameter_format: 'NAMED' } : {}),
      ...(template.ttlSeconds ? { message_send_ttl_seconds: template.ttlSeconds } : {}),
      components: createComponents(forMeta(template), template.examples, template.headerExample),
    }),
  });
}

/** Deletes one language of a template at Meta. Without the id Meta would delete every language of the name. */
export async function deleteMetaTemplate(config: WhatsAppConfig, name: string, metaId: string): Promise<void> {
  const params = new URLSearchParams({ name, hsm_id: metaId });
  await graph('delete template', config, `/${businessAccount(config, 'delete template')}/message_templates?${params}`, { method: 'DELETE' });
}

/**
 * Uploads the sample file of a media heading with Meta's resumable upload and returns its handle. The session belongs to the Meta app,
 * and the bytes go with "OAuth" in place of "Bearer".
 */
export async function uploadSample(config: WhatsAppConfig, appId: string, file: Blob, name: string): Promise<string> {
  const params = new URLSearchParams({ file_length: String(file.size), file_type: file.type, file_name: name });
  const session = asString((await graph('start sample upload', config, `/${appId}/uploads?${params}`, { method: 'POST' }))['id']);
  if (!session?.startsWith('upload:')) throw new WhatsAppApiError('start sample upload', 'Meta did not open an upload');
  const response = await fetch(`${whatsappGraph()}/${session}`, {
    method: 'POST',
    headers: { Authorization: `OAuth ${config.token}`, file_offset: '0' },
    body: file,
    signal: AbortSignal.timeout(60_000),
  });
  const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || answer['error']) throw new WhatsAppApiError('upload sample', JSON.stringify(answer['error'] ?? answer).split(config.token).join('[token]'));
  const handle = asString(answer['h']);
  if (!handle) throw new WhatsAppApiError('upload sample', 'Meta did not return a handle');
  return handle;
}

export interface MetaTemplate extends Partial<TemplateShape> {
  name: string;
  language: string;
  status: string;
  rejectedReason?: string;
  category?: string;
  examples?: string[];
  headerExample?: string;
  /** Why we cannot send it: it needs something we have no way to fill in. */
  unsendable?: string;
  metaId?: string;
}

/** The sample values Meta kept for one text part, in the order of its variables. */
function samplesOf(part: Record<string, unknown>, kind: 'header' | 'body', text: string, named: boolean): string[] {
  const example = isRecord(part['example']) ? part['example'] : {};
  if (!named) {
    const list = kind === 'body' ? asArray(example['body_text'])[0] : example['header_text'];
    return asArray(list).flatMap((value) => (typeof value === 'string' ? [value] : []));
  }
  const pairs = asArray(example[`${kind}_text_named_params`]).filter(isRecord);
  return variablesIn(text, 'named').map((name) => asString(pairs.find((p) => p['param_name'] === name)?.['example']) ?? '');
}

/** One of Meta's buttons as one of ours; null for a kind we cannot send. */
function readCta(button: Record<string, unknown>): TemplateCta | null {
  const text = asString(button['text']);
  const first = Array.isArray(button['example']) ? asString(button['example'][0]) : asString(button['example']);
  if (button['type'] === 'COPY_CODE') return { type: 'copy', example: first ?? '' };
  if (button['type'] === 'PHONE_NUMBER') {
    const phone = asString(button['phone_number']);
    return text && phone ? { type: 'phone', text, phone } : null;
  }
  const url = button['type'] === 'URL' ? asString(button['url']) : null;
  if (!text || !url) return null;
  if (!urlHasVariable(url)) return { type: 'url', text, url };
  const prefix = url.slice(0, url.indexOf('{{'));
  const example = first?.startsWith(prefix) ? first.slice(prefix.length) : first;
  return { type: 'url', text, url, ...(example ? { example } : {}) };
}

const BLANK = /\{\{\s*([^}]*?)\s*\}\}/g;

const mediaOf = (format: string | null): 'image' | 'video' | 'document' | null => (format === 'IMAGE' ? 'image' : format === 'VIDEO' ? 'video' : format === 'DOCUMENT' ? 'document' : null);

/** One card of Meta's carousel as one of ours; null when it holds something we cannot send. */
function readCard(raw: unknown): { card: TemplateCard; format: 'image' | 'video' } | null {
  const parts = asArray(isRecord(raw) ? raw['components'] : null).filter(isRecord);
  const format = mediaOf(asString(parts.find((p) => p['type'] === 'HEADER')?.['format']));
  if (format !== 'image' && format !== 'video') return null;
  const body = asString(parts.find((p) => p['type'] === 'BODY')?.['text']);
  if (body?.includes('{{')) return null;
  const given = asArray(parts.find((p) => p['type'] === 'BUTTONS')?.['buttons']).filter(isRecord);
  const buttons = given.flatMap((b): CardButton[] => {
    if (b['type'] === 'QUICK_REPLY') {
      const words = asString(b['text']);
      return words ? [{ type: 'quick_reply', text: words }] : [];
    }
    const cta = readCta(b);
    if (cta?.type === 'url' && !urlHasVariable(cta.url)) return [{ type: 'url', text: cta.text, url: cta.url }];
    return cta?.type === 'phone' ? [{ type: 'phone', text: cta.text, phone: cta.phone }] : [];
  });
  return buttons.length === given.length ? { card: { ...(body ? { body } : {}), buttons }, format } : null;
}

/** The words WhatsApp writes for a login code template. */
export const authBody = (security: boolean): string => `{{1}} is your verification code.${security ? ' For your security, do not share this code.' : ''}`;
export const authFooter = (minutes: number): string => `This code expires in ${minutes} minutes.`;

/** Meta's copy-code login template as ours, or null when its button is of another kind. Meta lists that button as a web address. */
function readAuth(parts: readonly Record<string, unknown>[]): Partial<MetaTemplate> | null {
  const buttons = asArray(parts.find((p) => p['type'] === 'BUTTONS')?.['buttons']).filter(isRecord);
  const button = buttons[0];
  const copies = buttons.length === 1 && button !== undefined && (button['otp_type'] === 'COPY_CODE' || (asString(button['url']) ?? '').includes('otp_type=COPY_CODE'));
  if (!copies) return null;
  const bodyPart = parts.find((p) => p['type'] === 'BODY');
  const security = bodyPart?.['add_security_recommendation'] === true || (asString(bodyPart?.['text']) ?? '').includes('security');
  const footerPart = parts.find((p) => p['type'] === 'FOOTER');
  const stated = footerPart?.['code_expiration_minutes'] ?? /(\d+) minutes?/.exec(asString(footerPart?.['text']) ?? '')?.[1];
  const minutes = Number(stated);
  const expires = Number.isInteger(minutes) && minutes > 0;
  return { body: authBody(security), examples: ['123456'], auth: { security, ...(expires ? { expiresMinutes: minutes } : {}) }, ...(expires ? { footer: authFooter(minutes) } : {}) };
}

/** One template as Meta lists it, or null when it has no name, language or status. */
export function readMetaTemplate(entry: unknown): MetaTemplate | null {
  if (!isRecord(entry)) return null;
  const name = asString(entry['name']);
  const language = asString(entry['language']);
  const status = asString(entry['status']);
  if (!name || !language || !status) return null;
  const reason = asString(entry['rejected_reason']);
  const category = asString(entry['category']);
  const metaId = asString(entry['id']);
  const found: MetaTemplate = { name, language, status, ...(reason ? { rejectedReason: reason } : {}), ...(category ? { category } : {}), ...(metaId ? { metaId } : {}) };
  const parts = asArray(entry['components']).filter(isRecord);
  const blanks = parts.flatMap((part) => [...(asString(part['text']) ?? '').matchAll(BLANK)].map((m) => m[1] ?? ''));
  const named = entry['parameter_format'] === 'NAMED' || blanks.some((b) => !/^\d+$/.test(b));
  if (named) found.parameterFormat = 'named';
  if (typeof entry['message_send_ttl_seconds'] === 'number') found.ttlSeconds = entry['message_send_ttl_seconds'];
  let unsendable: string | undefined = named && blanks.some((b) => !NAMED_VARIABLE.test(b)) ? 'Its blanks are written in a way we cannot fill.' : undefined;
  if (category === 'AUTHENTICATION') {
    const login = readAuth(parts);
    if (login) return { ...found, ...login };
  }
  for (const part of parts) {
    const type = asString(part['type']);
    const text = asString(part['text']);
    if (type === 'BODY' && text) {
      found.body = text;
      found.examples = samplesOf(part, 'body', text, named);
    } else if (type === 'FOOTER' && text) {
      found.footer = text;
    } else if (type === 'HEADER') {
      const media = mediaOf(asString(part['format']));
      if (media) found.headerFormat = media;
      else if (asString(part['format']) !== 'TEXT' || !text) unsendable ??= 'It has a heading we cannot send.';
      else {
        found.header = text;
        const sample = samplesOf(part, 'header', text, named)[0];
        if (sample) found.headerExample = sample;
      }
    } else if (type === 'BUTTONS') {
      const buttons = asArray(part['buttons']).filter(isRecord);
      const quick = buttons.flatMap((b) => (b['type'] === 'QUICK_REPLY' && asString(b['text']) ? [asString(b['text']) as string] : []));
      const others = buttons.filter((b) => b['type'] !== 'QUICK_REPLY');
      const ctas = others.flatMap((b) => readCta(b) ?? []);
      if (quick.length) found.buttons = quick;
      if (ctas.length) found.ctas = ctas;
      const ctasFirst = quick.length > 0 && others.length > 0 && buttons[0]?.['type'] !== 'QUICK_REPLY';
      if (ctasFirst) found.ctasFirst = true;
      // The values of a send name each button by its place, so the two kinds must each be in one run.
      const kinds = buttons.map((b) => b['type'] === 'QUICK_REPLY');
      const mixed = kinds.filter((kind, i) => i > 0 && kind !== kinds[i - 1]).length > 1;
      if (ctas.length < others.length || mixed) unsendable ??= 'It has a button we cannot send yet.';
      // A copy of one of our click-counting templates: the shop's own address is saved only with the original.
      const base = clickBase();
      if (base && ctas.some((cta) => cta.type === 'url' && cta.url.startsWith(base))) unsendable ??= 'It counts clicks, but its real address is not saved here. Delete it and make a new one.';
    } else if (type === 'LIMITED_TIME_OFFER') {
      const offer = isRecord(part['limited_time_offer']) ? part['limited_time_offer'] : {};
      const words = asString(offer['text']);
      if (words) found.offer = { text: words, expires: offer['has_expiration'] === true };
      else unsendable ??= 'It has an offer we cannot send.';
    } else if (type === 'CAROUSEL') {
      const given = asArray(part['cards']);
      const cards = given.flatMap((raw) => readCard(raw) ?? []);
      const format = cards[0]?.format;
      if (!format || cards.length !== given.length || cards.some((c) => c.format !== format)) unsendable ??= 'It has cards we cannot send.';
      else {
        found.cards = cards.map((c) => c.card);
        found.cardFormat = format;
      }
    } else if (type !== 'BODY') {
      unsendable ??= 'It has a part we cannot send yet.';
    }
  }
  return unsendable ? { ...found, unsendable } : found;
}

/** Reads every template Meta holds for the business account, page by page, or only those of one name. */
export async function fetchTemplates(config: WhatsAppConfig, name?: string): Promise<MetaTemplate[]> {
  const params = new URLSearchParams({ fields: 'id,name,language,status,rejected_reason,category,components,parameter_format,message_send_ttl_seconds', limit: '200', ...(name ? { name } : {}) });
  const found: MetaTemplate[] = [];
  for (;;) {
    const answer = await graph('read templates', config, `/${businessAccount(config, 'read templates')}/message_templates?${params}`);
    // Without its list an answer must not read as an account with no templates.
    if (!Array.isArray(answer['data'])) throw new Error('read templates: Meta answered with no list of templates');
    for (const entry of answer['data']) {
      const template = readMetaTemplate(entry);
      // Meta's name filter also matches longer names.
      if (template && (!name || template.name === name)) found.push(template);
    }
    const paging = isRecord(answer['paging']) ? answer['paging'] : {};
    const after = isRecord(paging['cursors']) ? asString(paging['cursors']['after']) : null;
    if (!asString(paging['next']) || !after || after === params.get('after')) return found;
    params.set('after', after);
  }
}

/** Sends an approved template: the only message WhatsApp lets us start with. Returns Meta's message id. */
export async function sendTemplate(config: WhatsAppConfig, to: string, name: string, language: string, params: readonly string[], shape?: TemplateShape, extras?: SendExtras): Promise<string> {
  if (!isSendableNumber(to)) throw new Error('The number must be digits only with the country code, such as 919800000000');
  const template: Record<string, unknown> = { name, language: { code: language } };
  // Without the template's shape every value is a body value; with it, each goes to its heading, body or button.
  const components = shape ? sendComponents(shape, params, extras) : params.length ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }] : [];
  // A button that counts clicks gets a code made for this one send; its values are not the caller's.
  const clicks = shape && trackedButtons(shape).length ? await (await import('./whatsapp-click-store.js')).prepareClicks(config.phoneNumberId, shape, Date.now()) : null;
  components.push(...(clicks?.components ?? []));
  if (components.length) template['components'] = components;
  const answer = await graph('send template', config, `/${config.phoneNumberId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template', template }),
  });
  const id = asString(asArray(answer['messages']).map((m) => (isRecord(m) ? m['id'] : null)).find((v) => typeof v === 'string'));
  if (!id) throw new WhatsAppApiError('send template', 'Meta did not return a message id');
  await clicks?.sent(id);
  return id;
}

/** A free-form message with up to three quick-reply buttons (inside the customer's 24-hour window). A tap comes back as a message with the button's words. */
export async function sendButtons(config: WhatsAppConfig, to: string, body: string, buttons: readonly string[]): Promise<string> {
  if (!isSendableNumber(to)) throw new Error('The number must be digits only with the country code, such as 919800000000');
  if (buttons.length < 1 || buttons.length > 3) throw new Error('A message has one to three buttons');
  const answer = await graph('send buttons', config, `/${config.phoneNumberId}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'interactive',
      interactive: { type: 'button', body: { text: body.slice(0, 1024) }, action: { buttons: buttons.map((title, i) => ({ type: 'reply', reply: { id: `btn_${i + 1}`, title } })) } },
    }),
  });
  const id = asString(asArray(answer['messages']).map((m) => (isRecord(m) ? m['id'] : null)).find((v) => typeof v === 'string'));
  if (!id) throw new WhatsAppApiError('send buttons', 'Meta did not return a message id');
  return id;
}

export interface TemplateUpdate {
  /** The business account the template belongs to. */
  wabaId: string;
  name: string;
  language: string;
  /** Meta's word: APPROVED, REJECTED, PAUSED, DISABLED, PENDING... */
  status: string;
  reason?: string;
}

/** Meta's posts about template reviews (the "message_template_status_update" field of the same webhook). */
export function parseTemplateUpdates(payload: unknown): TemplateUpdate[] {
  const updates: TemplateUpdate[] = [];
  if (!isRecord(payload) || payload['object'] !== 'whatsapp_business_account') return updates;
  for (const entry of asArray(payload['entry'])) {
    if (!isRecord(entry)) continue;
    const wabaId = asString(entry['id']);
    for (const change of asArray(entry['changes'])) {
      if (!wabaId || !isRecord(change) || change['field'] !== 'message_template_status_update' || !isRecord(change['value'])) continue;
      const v = change['value'];
      const name = asString(v['message_template_name']);
      const language = asString(v['message_template_language']);
      const status = asString(v['event']);
      const reason = asString(v['reason']);
      if (name && language && status) updates.push({ wabaId, name, language, status: status.toUpperCase(), ...(reason ? { reason } : {}) });
    }
  }
  return updates;
}

/** One ready-made template of Meta's library. */
export interface LibraryTemplate {
  name: string;
  language: string;
  category: string;
  topic?: string;
  header?: string;
  body: string;
  /** Sample words for the body's blanks. */
  bodyParams: string[];
  /** What the buttons are; a web address one may take an ending ({{1}}). */
  buttons: { type: string; text: string; url?: string }[];
}

const MAX_LIBRARY_SHOWN = 50;

/** Searches Meta's template library. */
export async function browseLibrary(config: WhatsAppConfig, search: string, language: string): Promise<LibraryTemplate[]> {
  const params = new URLSearchParams({ limit: String(MAX_LIBRARY_SHOWN), ...(search ? { search } : {}), ...(language ? { language } : {}) });
  const answer = await graph('read library', config, `/message_template_library?${params}`);
  return asArray(answer['data']).filter(isRecord).flatMap((entry): LibraryTemplate[] => {
    const name = asString(entry['name']);
    const lang = asString(entry['language']);
    const body = asString(entry['body']);
    if (!name || !lang || !body) return [];
    const topic = asString(entry['topic']);
    const header = asString(entry['header']);
    const buttons = asArray(entry['buttons']).filter(isRecord).flatMap((b): LibraryTemplate['buttons'] => {
      const type = asString(b['type']);
      const url = asString(b['url']);
      return type ? [{ type, text: asString(b['text']) ?? '', ...(url ? { url } : {}) }] : [];
    });
    const bodyParams = asArray(entry['body_params']).flatMap((v) => (typeof v === 'string' ? [v] : []));
    return [{ name, language: lang, category: asString(entry['category']) ?? 'UTILITY', body, bodyParams, buttons, ...(topic ? { topic } : {}), ...(header ? { header } : {}) }];
  }).slice(0, MAX_LIBRARY_SHOWN);
}

export type LibraryButtonInput = { type: 'URL'; url: { base_url: string; url_suffix_example: string } } | { type: 'PHONE_NUMBER'; phone_number: string };

/** Makes one of the library's templates on the business account, under our own name. Meta gives library templates as utility ones. */
export async function createFromLibrary(config: WhatsAppConfig, input: { name: string; language: string; libraryName: string; buttons: readonly LibraryButtonInput[] }): Promise<{ status: string; metaId: string | null }> {
  const answer = await graph('add library template', config, `/${businessAccount(config, 'add library template')}/message_templates`, {
    method: 'POST',
    body: JSON.stringify({
      name: input.name,
      language: input.language,
      category: 'UTILITY',
      library_template_name: input.libraryName,
      ...(input.buttons.length ? { library_template_button_inputs: input.buttons } : {}),
    }),
  });
  return { status: asString(answer['status']) ?? 'PENDING', metaId: asString(answer['id']) };
}
