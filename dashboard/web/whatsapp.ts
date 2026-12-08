/** The words the WhatsApp page shows, kept apart from the page so they can be checked without a browser. */
import type { WhatsAppDelivery, WhatsAppMessageView } from '../shared/whatsapp.ts';
import type { WhatsAppSection } from './route.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The WhatsApp page's second menu, in the order shown. */
export const WA_MENU: ReadonlyArray<{ section: WhatsAppSection; label: string }> = [
  { section: 'dashboard', label: 'Dashboard' },
  { section: 'campaigns', label: 'Campaigns' },
  { section: 'sequences', label: 'Sequences' },
  { section: 'contacts', label: 'Contacts' },
  { section: 'templates', label: 'Templates' },
  { section: 'flows', label: 'Flows' },
  { section: 'links', label: 'Links & QR' },
  { section: 'chat', label: 'Chat' },
  { section: 'developers', label: 'Developers' },
  { section: 'connectors', label: 'Connectors' },
  { section: 'settings', label: 'Settings' },
];


/** "now", "5 min", "3 h", "Yesterday", "4 days": how long ago something happened. */
export function agoLabel(iso: string, now: number): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / MINUTE));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'Yesterday' : `${days} days`;
}

/** The same, as a sentence ending for under a message: "just now", "5 min ago", "yesterday". */
export function sinceLabel(iso: string, now: number): string {
  const ago = agoLabel(iso, now);
  return ago === 'now' ? 'just now' : ago === 'Yesterday' ? 'yesterday' : `${ago} ago`;
}

/** How long a free-form reply is still allowed, such as "5 h 20 min left", or "Closed". */
export function windowLabel(leftMs: number): string {
  if (leftMs <= 0) return 'Closed';
  if (leftMs < HOUR) return `${Math.max(1, Math.ceil(leftMs / MINUTE))} min left`;
  const hours = Math.floor(leftMs / HOUR);
  const minutes = Math.floor((leftMs % HOUR) / MINUTE);
  return minutes === 0 ? `${hours} h left` : `${hours} h ${minutes} min left`;
}

/** The customer as people read them: their name when WhatsApp gave one, else their number with a plus. */
export function whoLabel(contact: string, name: string | null): string {
  if (name) return name;
  return /^\d{7,15}$/.test(contact) ? `+${contact}` : contact;
}

const STATUS_WORDS: Record<WhatsAppDelivery, string> = { sent: 'Sent', delivered: 'Delivered', read: 'Read', failed: 'Not delivered' };

/** What to show under a message we sent: where it got to, and why it failed if it did. */
export function deliveryLabel(message: Pick<WhatsAppMessageView, 'direction' | 'status' | 'error'>): string | null {
  if (message.direction !== 'out' || message.status === null) return null;
  return message.status === 'failed' && message.error ? `${STATUS_WORDS.failed}: ${message.error}` : STATUS_WORDS[message.status];
}

/** The number's quality rating in words, since Meta answers GREEN, YELLOW or RED. */
export function qualityLabel(rating: string | null): string {
  switch (rating?.toUpperCase()) {
    case 'GREEN':
      return 'Good';
    case 'YELLOW':
      return 'Medium: take care with what is sent';
    case 'RED':
      return 'Poor: Meta may limit this number';
    default:
      return rating ?? 'Not known yet';
  }
}

const LIMITS: Readonly<Record<string, string>> = { TIER_50: '50', TIER_250: '250', TIER_1K: '1,000', TIER_2K: '2,000', TIER_10K: '10,000', TIER_100K: '100,000' };

/** Meta's daily limit tier in words: how many different people the number may start a conversation with in a day. */
export function limitLabel(tier: string | null): string {
  if (tier === null) return 'Not known';
  if (tier === 'TIER_UNLIMITED') return 'No limit';
  return Object.hasOwn(LIMITS, tier) ? `${LIMITS[tier]} people a day` : tier;
}

const STANDINGS: Readonly<Record<string, string>> = {
  APPROVED: 'Approved',
  VERIFIED: 'Verified',
  NOT_VERIFIED: 'Not verified',
  PENDING: 'Waiting for Meta',
  PENDING_REVIEW: 'Waiting for Meta',
  REJECTED: 'Refused by Meta',
  DECLINED: 'Refused by Meta',
  EXPIRED: 'Expired',
  AVAILABLE_WITHOUT_REVIEW: 'Usable without review',
};

/** One of Meta's status words in plain words; one we do not know is shown as it is, without the underscores. */
export function standingLabel(value: string | null): string {
  if (value === null) return 'Not known';
  return STANDINGS[value.toUpperCase()] ?? value.replaceAll('_', ' ').toLowerCase();
}

/** The text under a conversation's name: the last message, with "You:" in front of one we sent, or saying that it was not delivered. */
export function snippetOf(text: string, direction: 'in' | 'out', failed = false): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (direction === 'in') return flat;
  return failed ? `Not delivered: ${flat}` : `You: ${flat}`;
}

export type ChatTab = 'open' | 'mine' | 'unassigned' | 'resolved';

/**
 * Which tabs a conversation shows in: Resolved holds the resolved ones; Open holds every unresolved one; Mine holds the open ones
 * assigned to this person; Unassigned holds the open ones nobody has.
 */
export function belongsTo(chat: { status: 'open' | 'resolved'; assignee: string | null }, tab: ChatTab, me: string | null): boolean {
  if (tab === 'resolved') return chat.status === 'resolved';
  if (chat.status === 'resolved') return false;
  if (tab === 'open') return true;
  if (tab === 'mine') return me !== null && chat.assignee === me;
  return chat.assignee === null;
}

/** The address Meta must be given for the webhook, for the page to show. */
export const callbackAddress = (origin: string): string => `${origin.replace(/\/$/, '')}/publisher/api/webhooks/whatsapp`;

/** A campaign's result in one line. A message Meta later refused to deliver counts as failed, not as sent. */
export function campaignCounts(c: { sent: number; failed: number; skipped: number; delivered: number; read: number; undelivered: number }): string {
  return `${Math.max(0, c.sent - c.undelivered)} sent · ${c.delivered} delivered · ${c.read} read · ${c.failed + c.undelivered} failed · ${c.skipped} skipped`;
}

/** The words a person wrote with a file; messages carry "[image] words" so that lists have something to show. */
export function captionOf(message: { type: string; text: string }): string {
  const label = `[${message.type}]`;
  return ['image', 'audio', 'video', 'document', 'sticker'].includes(message.type) && message.text.startsWith(label) ? message.text.slice(label.length).trim() : message.text;
}

export const mediaAddress = (brand: string, messageId: string): string => `/api/whatsapp-media?brand=${encodeURIComponent(brand)}&id=${encodeURIComponent(messageId)}`;
