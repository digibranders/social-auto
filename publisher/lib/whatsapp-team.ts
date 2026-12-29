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
/** A member id, or the `<product>:<person>` a product sends as who did it. */
export const MAX_WHO_LENGTH = 64;
export const MAX_NOTE_LENGTH = 1000;
export const MAX_CHAT_EVENTS = 50;
const CONTACT = /^[A-Za-z0-9._:-]{1,64}$/;

export const CHAT_EVENT_TYPES = ['assigned', 'unassigned', 'resolved', 'reopened', 'takenOver', 'handedBack', 'askedHuman'] as const;

/** One thing the team did to a conversation, shown in the thread between the messages. */
export interface ChatEvent {
  type: (typeof CHAT_EVENT_TYPES)[number];
  at: string;
  by: string;
  /** Who it was given to (`assigned` only). */
  assignee?: string;
  /** The handoff note or closing note, if one was written. */
  note?: string;
}

export interface ChatState {
  /** A person: a member id from the product, or a name typed in the dashboard or a flow. */
  assignee?: string;
  /** ISO time the team resolved the conversation; it stays resolved until the customer writes after this. */
  resolvedAt?: string;
  /** Who made the latest change, and when (ISO). */
  by?: string;
  at?: string;
  /** When someone on the team last opened it, for the unread count. */
  readAt?: string;
  /** When a person last replied from the inbox, which pauses the bot. */
  humanAt?: string;
  /** When the customer sent the word that asks for a person, which pauses the bot whatever the settings say. */
  askedHumanAt?: string;
  /** Oldest first, the newest 50. */
  events?: ChatEvent[];
}

export interface QuickReply {
  id: string;
  title: string;
  text: string;
}

/** How the team's inbox behaves. */
export interface InboxSettings {
  /** 'simple' shows Inbox and Resolved only; missing means the four team lists. */
  style?: 'simple';
  /** The word that asks for a person; missing means off. */
  humanWord?: string;
  /** A customer who writes on a resolved chat goes back to the person who had it. */
  reopenToAgent: boolean;
  /** Automatic replies stop once a person has replied. */
  pauseBot: boolean;
  /** New conversations are shared among `agents`. */
  autoAssign: boolean;
  /** Only conversations that began after this are shared out. */
  autoAssignSince?: string;
  /** Member ids, kept by the product when the settings are saved. */
  agents: string[];
}

const DEFAULT_INBOX: InboxSettings = { reopenToAgent: true, pauseBot: true, autoAssign: false, agents: [] };
export const MAX_AGENTS = 100;

export interface TeamFile {
  /** By contact. */
  chats: Record<string, ChatState>;
  quickReplies: QuickReply[];
  /** Missing means the settings we start with. */
  settings?: InboxSettings;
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

function cleanLine(value: unknown, max: number): string {
  const name = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  if (!name) throw new TeamError('Say who you are first.');
  if (name.length > max) throw new TeamError(`A name can be at most ${max} characters.`);
  return name;
}

/** A person's name as the team writes it: trimmed, on one line, at most 40 characters. */
export const cleanName = (value: unknown): string => cleanLine(value, MAX_NAME_LENGTH);

/** Who did something, or who a conversation is given to: a name or an id, at most 64 characters. */
const cleanWho = (value: unknown): string => cleanLine(value, MAX_WHO_LENGTH);

/** A handoff or closing note: optional, may run over several lines. */
function cleanNote(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new TeamError('That note is not valid.');
  const note = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim();
  if (note.length > MAX_NOTE_LENGTH) throw new TeamError(`A note can be at most ${MAX_NOTE_LENGTH} characters.`);
  return note || null;
}

const assertContact = (contact: unknown): string => {
  if (typeof contact !== 'string' || !CONTACT.test(contact)) throw new TeamError('That conversation is not valid.');
  return contact;
};

function readEvents(value: unknown, contact: string): ChatEvent[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`whatsapp-team.json: chats.${contact}.events must be an array`);
  return value.map((entry, index): ChatEvent => {
    const where = `whatsapp-team.json: chats.${contact}.events[${index}]`;
    if (!isRecord(entry)) throw new Error(`${where} must be an object`);
    const type = CHAT_EVENT_TYPES.find((t) => t === entry['type']);
    const by = text(entry['by']);
    if (!type || !by || !isTime(entry['at'])) throw new Error(`${where} needs type, by and at`);
    const assignee = text(entry['assignee']);
    const note = text(entry['note']);
    return { type, at: entry['at'], by, ...(assignee ? { assignee } : {}), ...(note ? { note } : {}) };
  });
}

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
      const events = readEvents(value['events'], contact);
      const { readAt, humanAt, askedHumanAt } = value;
      chats[contact] = {
        ...(isTime(readAt) ? { readAt } : {}),
        ...(isTime(humanAt) ? { humanAt } : {}),
        ...(isTime(askedHumanAt) ? { askedHumanAt } : {}),
        ...(assignee ? { assignee } : {}),
        ...(isTime(value['resolvedAt']) ? { resolvedAt: value['resolvedAt'] } : {}),
        ...(by ? { by } : {}),
        ...(isTime(value['at']) ? { at: value['at'] } : {}),
        ...(events.length ? { events } : {}),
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
  const saved = raw['settings'];
  if (saved !== undefined && !isRecord(saved)) throw new Error('whatsapp-team.json: "settings" must be an object');
  return { chats, quickReplies, ...(saved ? { settings: readSettings(saved) } : {}) };
}

function readSettings(raw: Record<string, unknown>): InboxSettings {
  const flag = (key: 'reopenToAgent' | 'pauseBot' | 'autoAssign'): boolean => (typeof raw[key] === 'boolean' ? (raw[key] as boolean) : DEFAULT_INBOX[key]);
  const since = raw['autoAssignSince'];
  const agents = Array.isArray(raw['agents']) ? raw['agents'].map(text).filter((a): a is string => a !== null) : [];
  const word = text(raw['humanWord']);
  return { reopenToAgent: flag('reopenToAgent'), pauseBot: flag('pauseBot'), autoAssign: flag('autoAssign'), ...(isTime(since) ? { autoAssignSince: since } : {}), agents, ...(raw['style'] === 'simple' ? { style: 'simple' as const } : {}), ...(word ? { humanWord: word } : {}) };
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

const withEvent = (events: ChatEvent[] | undefined, event: ChatEvent): ChatEvent[] => [...(events ?? []), event].slice(-MAX_CHAT_EVENTS);

export function resolveChat(team: TeamFile, contact: unknown, by: unknown, now: number, note?: unknown): TeamFile {
  const id = assertContact(contact);
  const done = stamp(cleanWho(by), now);
  const words = cleanNote(note);
  const events = withEvent(team.chats[id]?.events, { type: 'resolved', ...done, ...(words ? { note: words } : {}) });
  return withChat(team, id, { ...team.chats[id], resolvedAt: done.at, ...done, events });
}

/** The person behind `<product>:<person>`; a typed name is itself. */
const personOf = (by: string): string => by.slice(by.indexOf(':') + 1) || by;

/** Reopens the conversation and gives it to whoever reopened it. */
export function reopenChat(team: TeamFile, contact: unknown, by: unknown, now: number): TeamFile {
  const id = assertContact(contact);
  const { resolvedAt, ...rest } = team.chats[id] ?? {};
  const done = stamp(cleanWho(by), now);
  const events = resolvedAt ? { events: withEvent(rest.events, { type: 'reopened', ...done }) } : {};
  return withChat(team, id, { ...rest, assignee: personOf(done.by), ...done, ...events });
}

/** Assigns the conversation to a person, or to nobody when `assignee` is null. */
export function assignChat(team: TeamFile, contact: unknown, assignee: unknown, by: unknown, now: number, note?: unknown): TeamFile {
  const id = assertContact(contact);
  const { assignee: before, ...rest } = team.chats[id] ?? {};
  const who = assignee === null || assignee === undefined || assignee === '' ? null : cleanWho(assignee);
  const done = stamp(cleanWho(by), now);
  const words = cleanNote(note);
  const event: ChatEvent = { type: who ? 'assigned' : 'unassigned', ...done, ...(who ? { assignee: who } : {}), ...(words ? { note: words } : {}) };
  const events = (before ?? null) === who ? {} : { events: withEvent(rest.events, event) };
  return withChat(team, id, { ...rest, ...(who ? { assignee: who } : {}), ...done, ...events });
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

export const inboxSettingsOf = (team: TeamFile): InboxSettings => team.settings ?? DEFAULT_INBOX;

export const MAX_HUMAN_WORD_LENGTH = 40;

/** The word a customer sends to ask for a person, or empty for off. */
function cleanHumanWord(value: unknown): string {
  if (typeof value !== 'string') throw new TeamError('That word is not valid.');
  const word = value.replace(/\s+/g, ' ').trim();
  if (word.length > MAX_HUMAN_WORD_LENGTH) throw new TeamError(`The word can be at most ${MAX_HUMAN_WORD_LENGTH} characters.`);
  if (word.toLowerCase() === 'stop' || word.toLowerCase() === 'start') throw new TeamError('STOP and START already mean something else. Choose another word.');
  return word;
}

const bare = (value: string): string => value.trim().replace(/[.!?]+$/, '').trim().toLowerCase();

/** Whether the whole message is the chosen word, whatever its capitals. */
export const wantsHuman = (word: string | undefined, message: string): boolean => word !== undefined && bare(word) !== '' && bare(message) === bare(word);

/** Who handed the chat over: the customer with the chosen word, or the AI that could not answer. */
export type AskedBy = 'Customer' | 'AI';

/** A person is needed: automatic replies stop and the chat waits under Unassigned. A chat someone already has stays theirs. */
export function askForHuman(team: TeamFile, contact: unknown, now: number, by: AskedBy = 'Customer'): TeamFile {
  const id = assertContact(contact);
  const at = new Date(now).toISOString();
  if (effectiveAssignee(team, id, at) !== null) return team;
  const { assignee: _before, ...rest } = team.chats[id] ?? {};
  const events = withEvent(rest.events, { type: 'askedHuman', by, at });
  return withChat(team, id, { ...rest, askedHumanAt: at, events });
}

/** A person takes the conversation: it becomes theirs and automatic replies stop. */
export function takeOver(team: TeamFile, contact: unknown, by: unknown, now: number): TeamFile {
  const id = assertContact(contact);
  const done = stamp(cleanWho(by), now);
  const events = withEvent(team.chats[id]?.events, { type: 'takenOver', ...done });
  return withChat(team, id, { ...team.chats[id], assignee: personOf(done.by), humanAt: done.at, ...done, events });
}

/** Automatic replies may answer again: nobody has the conversation and no pause is left. */
export function handBack(team: TeamFile, contact: unknown, by: unknown, now: number): TeamFile {
  const id = assertContact(contact);
  const { assignee: _assignee, humanAt: _humanAt, askedHumanAt: _asked, ...rest } = team.chats[id] ?? {};
  const done = stamp(cleanWho(by), now);
  return withChat(team, id, { ...rest, ...done, events: withEvent(rest.events, { type: 'handedBack', ...done }) });
}

/** Changes only what is sent. Switching sharing on starts from now, so old conversations are not handed out all at once. */
export function setInboxSettings(team: TeamFile, input: { reopenToAgent?: unknown; pauseBot?: unknown; autoAssign?: unknown; agents?: unknown; style?: unknown; humanWord?: unknown }, now: number): TeamFile {
  const next: InboxSettings = { ...inboxSettingsOf(team) };
  for (const key of ['reopenToAgent', 'pauseBot', 'autoAssign'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new TeamError('A setting is either on or off.');
    next[key] = value;
  }
  if (input.agents !== undefined) {
    if (!Array.isArray(input.agents) || input.agents.length > MAX_AGENTS) throw new TeamError(`The people are a list of at most ${MAX_AGENTS}.`);
    next.agents = [...new Set(input.agents.map(cleanWho))];
  }
  if (input.style !== undefined) {
    if (input.style !== 'team' && input.style !== 'simple') throw new TeamError('The inbox style is team or simple.');
    if (input.style === 'simple') next.style = 'simple';
    else delete next.style;
  }
  if (input.humanWord !== undefined) {
    const word = cleanHumanWord(input.humanWord);
    if (word) next.humanWord = word;
    else delete next.humanWord;
  }
  if (!next.autoAssign) delete next.autoAssignSince;
  else next.autoAssignSince ??= new Date(now).toISOString();
  return { ...team, settings: next };
}

/** Who has the conversation now. When the customer wrote on a resolved one and giving it back is off, nobody has it until it is given again. */
export function effectiveAssignee(team: TeamFile, contact: string, lastInboundAt: string | null): string | null {
  const chat = team.chats[contact];
  if (!chat?.assignee) return null;
  const cameBack = chat.resolvedAt !== undefined && !isResolved(chat, lastInboundAt) && (chat.at === undefined || chat.at <= chat.resolvedAt);
  return cameBack && !inboxSettingsOf(team).reopenToAgent ? null : chat.assignee;
}

/** A person replied from the inbox: the bot steps back, and an unassigned conversation becomes theirs. */
export function recordHumanReply(team: TeamFile, contact: unknown, by: unknown, now: number, lastInboundAt: string | null = null): TeamFile {
  const id = assertContact(contact);
  const who = cleanWho(by);
  const given = effectiveAssignee(team, id, lastInboundAt) ? team : assignChat(team, id, personOf(who), who, now);
  return withChat(given, id, { ...given.chats[id], humanAt: new Date(now).toISOString() });
}

/** Whether automatic replies and flows must stay quiet for this person: someone replied and the conversation is not resolved since. */
export function humanHasTakenOver(team: TeamFile, contact: string): boolean {
  const chat = team.chats[contact];
  const since = [inboxSettingsOf(team).pauseBot ? chat?.humanAt : undefined, chat?.askedHumanAt];
  return since.some((at) => at !== undefined && (chat?.resolvedAt === undefined || chat.resolvedAt < at));
}

/** Looking at a conversation is not a change to it, so who and when it was last changed stay as they were. */
export function markRead(team: TeamFile, contact: unknown, now: number): TeamFile {
  const id = assertContact(contact);
  return withChat(team, id, { ...team.chats[id], readAt: new Date(now).toISOString() });
}

/** Their messages since we last looked or answered. */
export function unreadCount(messages: readonly { readonly direction: 'in' | 'out'; readonly at: string }[], chat: ChatState | undefined): number {
  const seen = messages.reduce((latest, m) => (m.direction === 'out' ? Math.max(latest, Date.parse(m.at)) : latest), chat?.readAt ? Date.parse(chat.readAt) : 0);
  return messages.filter((m) => m.direction === 'in' && Date.parse(m.at) > seen).length;
}

/** Someone left the team: their conversations go back to nobody and they are no longer shared new ones. */
export function releaseMember(team: TeamFile, member: unknown, by: unknown, now: number): TeamFile {
  const who = cleanWho(member);
  let next = team;
  for (const [contact, chat] of Object.entries(team.chats)) if (chat.assignee === who) next = assignChat(next, contact, null, by, now);
  const settings = next.settings;
  return settings?.agents.includes(who) ? { ...next, settings: { ...settings, agents: settings.agents.filter((a) => a !== who) } } : next;
}

/** Gives each new, untouched conversation to whoever has the fewest open ones. Returns the same value when there is nothing to do. */
export function autoAssign(team: TeamFile, conversations: readonly { readonly contact: string; readonly firstInboundAt: string | null }[], now: number): TeamFile {
  const { autoAssign: on, agents, autoAssignSince } = inboxSettingsOf(team);
  if (!on || !autoAssignSince || agents.length === 0) return team;
  const load = new Map(agents.map((agent) => [agent, 0]));
  for (const chat of Object.values(team.chats)) {
    const held = chat.assignee ? load.get(chat.assignee) : undefined;
    if (held !== undefined && !chat.resolvedAt) load.set(chat.assignee as string, held + 1);
  }
  let next = team;
  for (const { contact, firstInboundAt } of conversations) {
    const chat = next.chats[contact];
    if (!firstInboundAt || firstInboundAt < autoAssignSince || chat?.assignee || chat?.events?.length || chat?.resolvedAt || chat?.humanAt) continue;
    const [agent, held] = [...load].reduce((least, entry) => (entry[1] < least[1] ? entry : least));
    next = assignChat(next, contact, agent, 'Auto assign', now);
    load.set(agent, held + 1);
  }
  return next;
}

export function updateQuickReply(team: TeamFile, id: unknown, title: unknown, body: unknown): TeamFile {
  if (typeof id !== 'string' || !team.quickReplies.some((r) => r.id === id)) throw new TeamError('That saved reply does not exist.', 404);
  const others = team.quickReplies.filter((r) => r.id !== id);
  const { reply } = addQuickReply({ ...team, quickReplies: others }, title, body);
  return { ...team, quickReplies: team.quickReplies.map((r) => (r.id === id ? { ...reply, id } : r)) };
}
