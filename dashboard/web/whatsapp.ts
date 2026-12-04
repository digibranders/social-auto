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
  { section: 'chat', label: 'Chat' },
  { section: 'settings', label: 'Settings' },
  { section: 'developers', label: 'Developers' },
];

export type SoonSection = 'campaigns' | 'sequences' | 'contacts' | 'templates' | 'flows';

/** The menu entries that are not built yet: what each will do and what it needs, so the page says so plainly instead of showing something that does nothing. */
export const SOON: Record<SoonSection, { title: string; does: string; needs: string }> = {
  campaigns: {
    title: 'Campaigns',
    does: 'Send one approved template to a group of contacts, now or at a set time, and see how many were sent, delivered, read and failed.',
    needs: 'Contacts who have opted in, and templates that Meta has approved.',
  },
  sequences: {
    title: 'Sequences',
    does: 'A welcome message and up to seven follow-ups, each after a delay, that stop when the customer replies.',
    needs: 'Approved templates and contacts who have opted in.',
  },
  contacts: {
    title: 'Contacts',
    does: 'Import contacts from a file, put them in groups, tag them, and record who has opted in to hear from you.',
    needs: 'Nothing from Meta. This is our own list.',
  },
  templates: {
    title: 'Templates',
    does: 'Write message templates, send them to Meta for approval, and see which are approved or refused and why. Templates already approved in WhatsApp Manager can be brought in.',
    needs: 'The WhatsApp business account id (WHATSAPP_WABA_ID) on the server. Meta reviews each template, which takes up to about 24 hours.',
  },
  flows: {
    title: 'Flows',
    does: 'Build an automatic conversation with buttons, questions and answers, started by a keyword or an ad, that hands over to the team inbox when it cannot help.',
    needs: 'Messages and buttons, which the number already supports. This is the largest piece to build.',
  },
};

export const isSoon = (section: WhatsAppSection): section is SoonSection => Object.prototype.hasOwnProperty.call(SOON, section);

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

/** The text under a conversation's name: the last message, with "You:" in front of one we sent. */
export function snippetOf(text: string, direction: 'in' | 'out'): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return direction === 'out' ? `You: ${flat}` : flat;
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
