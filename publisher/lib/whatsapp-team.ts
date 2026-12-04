/**
 * What the team has done about WhatsApp conversations: who each one is assigned to, whether it is resolved, and the saved replies
 * everyone can use. Kept in its own file (whatsapp-team.json) apart from the messages, so assigning a chat never competes with an
 * incoming message for the same file.
 *
 * A conversation counts as resolved only until the customer writes again: a message from them after `resolvedAt` reopens it, with
 * nothing to be written when it arrives.
 */
import { randomUUID } from 'node:crypto';

export const MAX_NAME_LENGTH = 40;
export const MAX_REPLY_TITLE_LENGTH = 40;
export const MAX_REPLY_LENGTH = 1024;
export const MAX_QUICK_REPLIES = 30;
const CONTACT = /^[A-Za-z0-9._:-]{1,64}$/;

export interface ChatState {
  assignee?: string;
  /** ISO time the team resolved the conversation; it stays resolved until the customer writes after this. */
  resolvedAt?: string;
  /** Who made the latest change, and when (ISO). */
  by?: string;
  at?: string;
}

export interface QuickReply {
  id: string;
  title: string;
  text: string;
}

export interface TeamFile {
  /** By contact. */
  chats: Record<string, ChatState>;
  quickReplies: QuickReply[];
}

export const EMPTY_TEAM: TeamFile = { chats: {}, quickReplies: [] };

export class TeamError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'TeamError';
    this.status = status;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));

/** A person's name as the team writes it: trimmed, on one line, at most 40 characters. */
export function cleanName(value: unknown): string {
  const name = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  if (!name) throw new TeamError('Say who you are first.');
  if (name.length > MAX_NAME_LENGTH) throw new TeamError(`A name can be at most ${MAX_NAME_LENGTH} characters.`);
  return name;
}

const assertContact = (contact: unknown): string => {
  if (typeof contact !== 'string' || !CONTACT.test(contact)) throw new TeamError('That conversation is not valid.');
  return contact;
};

export function parseTeamFile(raw: unknown): TeamFile {
  if (!isRecord(raw)) throw new Error('whatsapp-team.json must be an object');
  const chats: Record<string, ChatState> = {};
  if (raw['chats'] !== undefined) {
    if (!isRecord(raw['chats'])) throw new Error('whatsapp-team.json: "chats" must be an object');
    for (const [contact, value] of Object.entries(raw['chats'])) {
      if (!CONTACT.test(contact)) throw new Error(`whatsapp-team.json: chats: "${contact}" is not a valid contact`);
      if (!isRecord(value)) throw new Error(`whatsapp-team.json: chats.${contact} must be an object`);
      const assignee = text(value['assignee']);
      const by = text(value['by']);
      if (value['resolvedAt'] !== undefined && !isTime(value['resolvedAt'])) throw new Error(`whatsapp-team.json: chats.${contact}.resolvedAt is not a date`);
      if (value['at'] !== undefined && !isTime(value['at'])) throw new Error(`whatsapp-team.json: chats.${contact}.at is not a date`);
      chats[contact] = {
        ...(assignee ? { assignee } : {}),
        ...(isTime(value['resolvedAt']) ? { resolvedAt: value['resolvedAt'] } : {}),
        ...(by ? { by } : {}),
        ...(isTime(value['at']) ? { at: value['at'] } : {}),
      };
    }
  }
  const replies = raw['quickReplies'] === undefined ? [] : raw['quickReplies'];
  if (!Array.isArray(replies)) throw new Error('whatsapp-team.json: "quickReplies" must be an array');
  const quickReplies = replies.map((entry, index): QuickReply => {
    if (!isRecord(entry)) throw new Error(`whatsapp-team.json: quickReplies[${index}] must be an object`);
    const id = text(entry['id']);
    const title = text(entry['title']);
    const body = text(entry['text']);
    if (!id || !title || !body) throw new Error(`whatsapp-team.json: quickReplies[${index}] needs id, title and text`);
    return { id, title, text: body };
  });
  return { chats, quickReplies };
}

/** Whether the conversation is resolved now: the team resolved it and the customer has not written since. */
export function isResolved(chat: ChatState | undefined, lastInboundAt: string | null): boolean {
  if (!chat?.resolvedAt) return false;
  return lastInboundAt === null || Date.parse(lastInboundAt) <= Date.parse(chat.resolvedAt);
}

const withChat = (team: TeamFile, contact: string, change: ChatState | null): TeamFile => {
  const chats = { ...team.chats };
  if (change === null || Object.keys(change).length === 0) delete chats[contact];
  else chats[contact] = change;
  return { ...team, chats };
};

const stamp = (by: string, now: number): { by: string; at: string } => ({ by, at: new Date(now).toISOString() });

export function resolveChat(team: TeamFile, contact: unknown, by: unknown, now: number): TeamFile {
  const id = assertContact(contact);
  return withChat(team, id, { ...team.chats[id], resolvedAt: new Date(now).toISOString(), ...stamp(cleanName(by), now) });
}

export function reopenChat(team: TeamFile, contact: unknown, by: unknown, now: number): TeamFile {
  const id = assertContact(contact);
  const { resolvedAt: _resolvedAt, ...rest } = team.chats[id] ?? {};
  return withChat(team, id, { ...rest, ...stamp(cleanName(by), now) });
}

/** Assigns the conversation to a person, or to nobody when `assignee` is null. */
export function assignChat(team: TeamFile, contact: unknown, assignee: unknown, by: unknown, now: number): TeamFile {
  const id = assertContact(contact);
  const { assignee: _assignee, ...rest } = team.chats[id] ?? {};
  const who = assignee === null || assignee === undefined || assignee === '' ? null : cleanName(assignee);
  return withChat(team, id, { ...rest, ...(who ? { assignee: who } : {}), ...stamp(cleanName(by), now) });
}

export function addQuickReply(team: TeamFile, title: unknown, body: unknown): { team: TeamFile; reply: QuickReply } {
  const name = text(title);
  const words = text(body);
  if (!name) throw new TeamError('Give the saved reply a title.');
  if (!words) throw new TeamError('Write the saved reply.');
  if (name.length > MAX_REPLY_TITLE_LENGTH) throw new TeamError(`A title can be at most ${MAX_REPLY_TITLE_LENGTH} characters.`);
  if (words.length > MAX_REPLY_LENGTH) throw new TeamError(`A saved reply can be at most ${MAX_REPLY_LENGTH} characters.`);
  if (team.quickReplies.length >= MAX_QUICK_REPLIES) throw new TeamError(`At most ${MAX_QUICK_REPLIES} saved replies. Delete one first.`, 409);
  if (team.quickReplies.some((r) => r.title.toLowerCase() === name.toLowerCase())) throw new TeamError('A saved reply with that title already exists.', 409);
  const reply: QuickReply = { id: randomUUID(), title: name, text: words };
  return { team: { ...team, quickReplies: [...team.quickReplies, reply] }, reply };
}

export function deleteQuickReply(team: TeamFile, id: unknown): TeamFile {
  if (typeof id !== 'string' || !team.quickReplies.some((r) => r.id === id)) throw new TeamError('That saved reply does not exist.', 404);
  return { ...team, quickReplies: team.quickReplies.filter((r) => r.id !== id) };
}
