/**
 * WhatsApp Business Platform (Cloud API): what Meta sends us, what we keep, and what we send back.
 *
 * Meta posts every incoming message and every delivery update to one webhook (api/webhooks/whatsapp.ts). Meta retries a post
 * that was not answered with 200 and may repeat one, so everything here is safe to apply twice.
 *
 * Slice 1 is one number, set in the environment (WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN), and one shared list of messages.
 * Numbers that belong to a client (stored encrypted, like channels) come with the customer-connect step, not here.
 */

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
  contactName?: string;
  type: string;
  text: string;
  /** ISO time. */
  at: string;
  phoneNumberId: string;
  /** Messages we sent only. */
  status?: DeliveryStatus;
  error?: string;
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
}

export interface StatusUpdate {
  id: string;
  status: DeliveryStatus;
  at: string;
  recipient: string;
  phoneNumberId: string;
  error?: string;
}

export interface WebhookEvents {
  messages: IncomingMessage[];
  statuses: StatusUpdate[];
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

/** Everything useful in one webhook post. Anything that is not a WhatsApp messages post gives nothing. */
export function parseWhatsAppWebhook(payload: unknown, now: number): WebhookEvents {
  const events: WebhookEvents = { messages: [], statuses: [] };
  if (!isRecord(payload) || payload['object'] !== 'whatsapp_business_account') return events;
  for (const entry of asArray(payload['entry'])) {
    if (!isRecord(entry)) continue;
    for (const change of asArray(entry['changes'])) {
      if (!isRecord(change) || change['field'] !== 'messages' || !isRecord(change['value'])) continue;
      const value = change['value'];
      const phoneNumberId = asString(isRecord(value['metadata']) ? value['metadata']['phone_number_id'] : null);
      if (!phoneNumberId) continue;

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
        events.messages.push({
          id,
          from,
          type,
          text: textOf(raw, type).slice(0, MAX_TEXT_LENGTH),
          at: isoFromSeconds(raw['timestamp'], now),
          phoneNumberId,
          ...(name ? { name } : {}),
          ...(media ? { media } : {}),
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
        events.statuses.push({
          id,
          status: status as DeliveryStatus,
          at: isoFromSeconds(raw['timestamp'], now),
          recipient,
          phoneNumberId,
          ...(error ? { error: error.slice(0, 300) } : {}),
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
    });
    added++;
  }
  const messages = file.messages.map((message) => {
    if (message.direction !== 'out') return message;
    let next = message;
    for (const update of events.statuses) {
      if (update.id !== message.id || !improves(next.status, update.status)) continue;
      next = { ...next, status: update.status, ...(update.error ? { error: update.error } : {}) };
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

const keepNewest = (messages: WhatsAppMessage[]): WhatsAppMessage[] =>
  [...messages].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-MAX_STORED_MESSAGES);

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
        name: [...inbound].reverse().find((m) => m.contactName)?.contactName ?? null,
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

  constructor(step: string, detail: string) {
    super(`WhatsApp ${step} failed: ${detail.slice(0, 400)}`);
    this.name = 'WhatsAppApiError';
    this.reason = reasonOf(detail);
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
  const response = await fetch(`${whatsappGraph()}${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${config.token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || body['error']) throw new WhatsAppApiError(step, JSON.stringify(body['error'] ?? body).split(config.token).join('[token]'));
  return body;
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
export interface TemplateSubmission {
  name: string;
  language: string;
  category: 'MARKETING' | 'UTILITY';
  body: string;
  examples: string[];
  footer?: string;
  buttons?: string[];
}

/** Sends a template to Meta for review (needs the business account id). Returns Meta's status for it, usually PENDING. */
export async function submitTemplate(config: WhatsAppConfig, template: TemplateSubmission): Promise<string> {
  if (!config.wabaId) throw new WhatsAppApiError('submit template', 'the business account id is not set');
  const component: Record<string, unknown> = { type: 'BODY', text: template.body };
  if (template.examples.length) component['example'] = { body_text: [template.examples] };
  const components: Record<string, unknown>[] = [component];
  if (template.footer) components.push({ type: 'FOOTER', text: template.footer });
  if (template.buttons?.length) components.push({ type: 'BUTTONS', buttons: template.buttons.map((text) => ({ type: 'QUICK_REPLY', text })) });
  const answer = await graph('submit template', config, `/${config.wabaId}/message_templates`, {
    method: 'POST',
    body: JSON.stringify({ name: template.name, language: template.language, category: template.category, components }),
  });
  return asString(answer['status']) ?? 'PENDING';
}

export interface MetaTemplate {
  name: string;
  language: string;
  status: string;
  rejectedReason?: string;
  category?: string;
  /** The words, when the template has a text body. */
  body?: string;
  examples?: string[];
  footer?: string;
  /** The quick-reply buttons. */
  buttons?: string[];
  /** Why we cannot send it: it needs something we have no way to fill in. */
  unsendable?: string;
}

const BLANK = /\{\{\s*([^}]*?)\s*\}\}/g;

/** One template as Meta lists it, or null when it has no name, language or status. */
export function readMetaTemplate(entry: unknown): MetaTemplate | null {
  if (!isRecord(entry)) return null;
  const name = asString(entry['name']);
  const language = asString(entry['language']);
  const status = asString(entry['status']);
  if (!name || !language || !status) return null;
  const reason = asString(entry['rejected_reason']);
  const category = asString(entry['category']);
  const found: MetaTemplate = { name, language, status, ...(reason ? { rejectedReason: reason } : {}), ...(category ? { category } : {}) };
  let unsendable: string | undefined;
  for (const part of asArray(entry['components'])) {
    if (!isRecord(part)) continue;
    const type = asString(part['type']);
    const text = asString(part['text']);
    if (type === 'BODY' && text) {
      found.body = text;
      const example = isRecord(part['example']) ? asArray(part['example']['body_text'])[0] : undefined;
      found.examples = asArray(example).flatMap((value) => (typeof value === 'string' ? [value] : []));
      if ([...text.matchAll(BLANK)].some((m) => !/^\d+$/.test(m[1] ?? ''))) unsendable ??= 'It uses named blanks, which we cannot fill yet.';
    } else if (type === 'FOOTER' && text) {
      found.footer = text;
    } else if (type === 'HEADER') {
      if (asString(part['format']) !== 'TEXT') unsendable ??= 'It has a picture, video or file at the top.';
      else if (text && text.includes('{{')) unsendable ??= 'Its heading has a blank to fill in.';
    } else if (type === 'BUTTONS') {
      const buttons = asArray(part['buttons']).filter(isRecord);
      const quick = buttons.flatMap((b) => (b['type'] === 'QUICK_REPLY' && asString(b['text']) ? [asString(b['text']) as string] : []));
      if (quick.length) found.buttons = quick;
      const fixed = (b: Record<string, unknown>): boolean => b['type'] === 'QUICK_REPLY' || b['type'] === 'PHONE_NUMBER' || (b['type'] === 'URL' && !String(b['url']).includes('{{'));
      if (!buttons.every(fixed)) unsendable ??= 'It has a button that needs a value each time.';
    } else if (type !== 'BODY') {
      unsendable ??= 'It has cards or an offer, which we cannot send yet.';
    }
  }
  return unsendable ? { ...found, unsendable } : found;
}

/** Reads every template Meta holds for the business account. */
export async function fetchTemplates(config: WhatsAppConfig): Promise<MetaTemplate[]> {
  if (!config.wabaId) throw new WhatsAppApiError('read templates', 'the business account id is not set');
  const params = new URLSearchParams({ fields: 'name,language,status,rejected_reason,category,components', limit: '200' });
  const answer = await graph('read templates', config, `/${config.wabaId}/message_templates?${params}`);
  return asArray(answer['data']).flatMap((entry): MetaTemplate[] => {
    const template = readMetaTemplate(entry);
    return template ? [template] : [];
  });
}

/** Sends an approved template: the only message WhatsApp lets us start with. Returns Meta's message id. */
export async function sendTemplate(config: WhatsAppConfig, to: string, name: string, language: string, params: readonly string[]): Promise<string> {
  if (!isSendableNumber(to)) throw new Error('The number must be digits only with the country code, such as 919800000000');
  const template: Record<string, unknown> = { name, language: { code: language } };
  if (params.length) template['components'] = [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }];
  const answer = await graph('send template', config, `/${config.phoneNumberId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template', template }),
  });
  const id = asString(asArray(answer['messages']).map((m) => (isRecord(m) ? m['id'] : null)).find((v) => typeof v === 'string'));
  if (!id) throw new WhatsAppApiError('send template', 'Meta did not return a message id');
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
