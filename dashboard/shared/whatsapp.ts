/** What the publisher's /api/whatsapp answers, read strictly, so the page never shows something it did not understand. */

export type WhatsAppDirection = 'in' | 'out';
export type WhatsAppDelivery = 'sent' | 'delivered' | 'read' | 'failed';

export interface WhatsAppMessageView {
  id: string;
  direction: WhatsAppDirection;
  contact: string;
  contactName: string | null;
  type: string;
  text: string;
  at: string;
  status: WhatsAppDelivery | null;
  error: string | null;
  ref: string | null;
  /** What kind of file the message carries; the file itself is asked for by the message's id. */
  media: WhatsAppMediaView | null;
}

export interface WhatsAppMediaView {
  kind: 'image' | 'audio' | 'video' | 'file';
  name: string | null;
}

export interface WhatsAppConversationView {
  contact: string;
  name: string | null;
  lastText: string;
  lastAt: string;
  lastDirection: WhatsAppDirection;
  /** True when the last message is one of ours that was not delivered, so the person has not been answered. */
  lastFailed: boolean;
  /** Whether a free-form reply is allowed now: the customer wrote within the last 24 hours. */
  windowOpen: boolean;
  windowLeftMs: number;
  /** Resolved by the team and not written to by the customer since, or open. */
  status: 'open' | 'resolved';
  /** The team member who has it, or null. */
  assignee: string | null;
}

export interface WhatsAppQuickReplyView {
  id: string;
  title: string;
  text: string;
}

export interface WhatsAppLeadView {
  ref: string;
  messages: number;
  people: number;
  firstAt: string;
  lastAt: string;
}

export interface WhatsAppNumberView {
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
  status: string | null;
  messagingLimit: string | null;
  nameStatus: string | null;
  codeVerification: string | null;
  accountReview: string | null;
  businessVerification: string | null;
}

export interface WhatsAppClientRow {
  brand: string;
  /** The client's WhatsApp number id, or null while it has none. */
  phoneNumberId: string | null;
  conversations: number;
}

/** The number given to the client being shown. The token is never part of it, only where it comes from. */
export interface WhatsAppClientNumber {
  phoneNumberId: string;
  wabaId: string | null;
  source: 'saved' | 'server' | 'none';
}

export interface WhatsAppData {
  /** The client shown, or "unassigned" for conversations on a number no client owns. */
  brand: string;
  clients: WhatsAppClientRow[];
  /** How many conversations are on numbers no client owns. */
  unassigned: number;
  clientNumber: WhatsAppClientNumber | null;
  /** What is set up on the server, by name only. */
  setup: { send: boolean; webhook: boolean; waba: boolean };
  number: WhatsAppNumberView | null;
  numberError: string | null;
  conversations: WhatsAppConversationView[];
  quickReplies: WhatsAppQuickReplyView[];
  messages: WhatsAppMessageView[];
  leads: WhatsAppLeadView[];
}

const object = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const optional = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const direction = (v: unknown): WhatsAppDirection | null => (v === 'in' || v === 'out' ? v : null);
const delivery = (v: unknown): WhatsAppDelivery | null => (v === 'sent' || v === 'delivered' || v === 'read' || v === 'failed' ? v : null);
const isTime = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));

function mediaView(value: unknown): WhatsAppMediaView | null {
  const media = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  if (!media || typeof media['mime'] !== 'string') return null;
  const family = media['mime'].split('/')[0];
  const kind = family === 'image' || family === 'audio' || family === 'video' ? family : 'file';
  return { kind, name: typeof media['name'] === 'string' && media['name'] !== '' ? media['name'] : null };
}

/** A part that cannot be read is left out so the rest still shows; only a wrong shape as a whole is refused. */
export function parseWhatsApp(raw: unknown): WhatsAppData {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('The WhatsApp answer is not an object');
  const body = raw as Record<string, unknown>;
  const setup = object(body['setup']);

  const messages = list(body['messages']).flatMap((x): WhatsAppMessageView[] => {
    const m = object(x);
    const dir = direction(m['direction']);
    if (!dir || typeof m['id'] !== 'string' || typeof m['contact'] !== 'string' || !isTime(m['at'])) return [];
    return [{ id: m['id'], direction: dir, contact: m['contact'], contactName: optional(m['contactName']), type: text(m['type']), text: text(m['text']), at: m['at'], status: delivery(m['status']), error: optional(m['error']), ref: optional(m['ref']), media: mediaView(m['media']) }];
  });

  const conversations = list(body['conversations']).flatMap((x): WhatsAppConversationView[] => {
    const c = object(x);
    const last = object(c['last']);
    const dir = direction(last['direction']);
    if (typeof c['contact'] !== 'string' || !dir || !isTime(last['at'])) return [];
    return [{ contact: c['contact'], name: optional(c['name']), lastText: text(last['text']), lastAt: last['at'], lastDirection: dir, lastFailed: dir === 'out' && delivery(last['status']) === 'failed', windowOpen: c['windowOpen'] === true, windowLeftMs: count(c['windowLeftMs']), status: c['status'] === 'resolved' ? 'resolved' : 'open', assignee: optional(c['assignee']) }];
  });

  const quickReplies = list(body['quickReplies']).flatMap((x): WhatsAppQuickReplyView[] => {
    const r = object(x);
    return typeof r['id'] === 'string' && typeof r['title'] === 'string' && typeof r['text'] === 'string' && r['title'] !== '' && r['text'] !== '' ? [{ id: r['id'], title: r['title'], text: r['text'] }] : [];
  });

  const leads = list(body['leads']).flatMap((x): WhatsAppLeadView[] => {
    const l = object(x);
    return typeof l['ref'] === 'string' && isTime(l['firstAt']) && isTime(l['lastAt']) ? [{ ref: l['ref'], messages: count(l['messages']), people: count(l['people']), firstAt: l['firstAt'], lastAt: l['lastAt'] }] : [];
  });

  const clients = list(body['clients']).flatMap((x): WhatsAppClientRow[] => {
    const c = object(x);
    return typeof c['brand'] === 'string' && c['brand'] !== '' ? [{ brand: c['brand'], phoneNumberId: optional(c['phoneNumberId']), conversations: count(c['conversations']) }] : [];
  });
  const own = body['clientNumber'] === null || body['clientNumber'] === undefined ? null : object(body['clientNumber']);
  const clientNumber: WhatsAppClientNumber | null =
    own !== null && typeof own['phoneNumberId'] === 'string' && own['phoneNumberId'] !== ''
      ? { phoneNumberId: own['phoneNumberId'], wabaId: optional(own['wabaId']), source: own['source'] === 'saved' || own['source'] === 'server' ? own['source'] : 'none' }
      : null;

  const n = body['number'] === null || body['number'] === undefined ? null : object(body['number']);
  return {
    brand: optional(body['brand']) ?? 'unassigned',
    clients,
    unassigned: count(body['unassigned']),
    clientNumber,
    setup: { send: setup['send'] === true, webhook: setup['webhook'] === true, waba: setup['waba'] === true },
    number: n === null ? null : { displayPhoneNumber: optional(n['displayPhoneNumber']), verifiedName: optional(n['verifiedName']), qualityRating: optional(n['qualityRating']), status: optional(n['status']), messagingLimit: optional(n['messagingLimit']), nameStatus: optional(n['nameStatus']), codeVerification: optional(n['codeVerification']), accountReview: optional(n['accountReview']), businessVerification: optional(n['businessVerification']) },
    numberError: optional(body['numberError']),
    conversations,
    quickReplies,
    messages,
    leads,
  };
}
