/**
 * Answers WhatsApp messages with the AI (lib/whatsapp-ai.ts), as drafts for the team or by itself.
 *
 * The work is done after Meta has had its answer, so a slow model never holds up the webhook. Before anything is sent the chat is looked at
 * again: a person who took it over, a newer message or a STOP in the meantime wins. Limits: WHATSAPP_AI_MONTHLY_CAP questions a month for
 * each client, and 20 automatic answers a day to one person, so two robots cannot talk to each other for ever. The AI of another client here
 * is not answered at all.
 */
import { randomUUID } from 'node:crypto';
import { changeTeamFile } from '../api/whatsapp.js';
import { describeError } from './http.js';
import { inTurn } from './in-turn.js';
import { EditError } from './overrides.js';
import { loadWhatsApp, loadWhatsAppAi, loadWhatsAppCrm, loadWhatsAppNumbers, saveWhatsAppAi } from './store.js';
import { AiError, aiFromEnv, answerPace, askModel, cleanSettings, monthOf, readDecision, transcriptOf, waitingDraft, type AiChat, type AiDraft, type AiFile, type AiLast, type AiSettings, type Decision, type Line } from './whatsapp-ai.js';
import { hasStopped } from './whatsapp-crm.js';
import { digitsOf } from './whatsapp-crm-contacts.js';
import { chatIsQuiet } from './whatsapp-flows-run.js';
import { sendAndKeep } from './whatsapp-keep.js';
import { brandConfig, scopeMessages, type NumberEntry, type NumbersFile } from './whatsapp-numbers.js';
import { askForHuman } from './whatsapp-team.js';
import { describeNumber, MAX_TEXT_LENGTH, sendText, showTyping, windowLeftMs, type IncomingMessage, type WhatsAppConfig, type WhatsAppMessage } from './whatsapp.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DAILY_ANSWERS = 20;
const DEFAULT_MONTHLY_CAP = 1_000;
const DEFAULT_WAIT_MS = 4_000;
/** WhatsApp stops showing it after 25 seconds. */
const MAX_TYPING_MS = 24_000;
const READABLE: ReadonlySet<string> = new Set(['text', 'button', 'interactive']);
/** What a person has to look at or listen to. */
const FILES: ReadonlySet<string> = new Set(['image', 'video', 'audio', 'voice', 'document', 'location', 'contacts']);
export const HANDOVER_REPLY = 'Thanks for your message. Someone from our team will reply to you here.';

function numberFrom(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return process.env[name]?.trim() && Number.isFinite(value) && value >= 0 ? value : fallback;
}
export const monthlyCap = (): number => numberFrom('WHATSAPP_AI_MONTHLY_CAP', DEFAULT_MONTHLY_CAP);

/** One read-change-save of a client's AI file. */
export function changeAi<T>(brand: string, change: (file: AiFile) => { file: AiFile; extra: T }): Promise<{ file: AiFile; extra: T }> {
  return inTurn(`whatsapp:ai:${brand}`, async () => {
    for (let attempt = 1; ; attempt++) {
      const { file, etag } = await loadWhatsAppAi(brand);
      const changed = change(file);
      if (changed.file === file) return changed;
      try {
        await saveWhatsAppAi(brand, changed.file, etag);
        return changed;
      } catch (error) {
        if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
        throw error;
      }
    }
  });
}

const withChat = (file: AiFile, contact: string, change: (chat: AiChat) => AiChat): AiFile => ({ ...file, chats: { ...file.chats, [contact]: change(file.chats[contact] ?? {}) } });
const usedCalls = (file: AiFile, now: number): number => (file.usage?.month === monthOf(now) ? file.usage.calls : 0);

/** Counts one question before it is asked. Answers false when the month's limit is reached. */
async function takeCall(brand: string, now: number): Promise<boolean> {
  const { extra } = await changeAi(brand, (file) => {
    const calls = usedCalls(file, now);
    return calls >= monthlyCap() ? { file, extra: false } : { file: { ...file, usage: { month: monthOf(now), calls: calls + 1 } }, extra: true };
  });
  return extra;
}

export async function saveAiSettings(brand: string, input: Parameters<typeof cleanSettings>[1]): Promise<AiSettings> {
  if (input.mode !== undefined && input.mode !== 'off' && aiFromEnv() === null) throw new AiError('AI replies are not set up on this server yet.', 409);
  return (await changeAi(brand, (file) => ({ file: { ...file, settings: cleanSettings(file.settings, input) }, extra: null }))).file.settings;
}

/** What the settings screen shows. */
export async function aiView(brand: string, now: number): Promise<{ available: boolean; settings: AiSettings; usage: { used: number; cap: number } }> {
  const { file } = await loadWhatsAppAi(brand);
  return { available: aiFromEnv() !== null, settings: file.settings, usage: { used: usedCalls(file, now), cap: monthlyCap() } };
}

async function messagesWith(brand: string, contact: string): Promise<WhatsAppMessage[]> {
  const [{ file }, { file: numbers }] = await Promise.all([loadWhatsApp(), loadWhatsAppNumbers()]);
  return scopeMessages(file, numbers, brand).messages.filter((m) => m.contact === contact);
}

/** The draft and the last decision of one chat, for the chat screen. */
export async function aiChatView(brand: string, contact: string, messages: readonly WhatsAppMessage[]): Promise<{ draft: AiDraft | null; last: AiLast | null }> {
  const chat = (await loadWhatsAppAi(brand)).file.chats[contact];
  return { draft: waitingDraft(chat, messages), last: chat?.last ?? null };
}

/** Whether the AI looks after this client's chats now, and how. */
export async function aiModeOf(brand: string): Promise<AiSettings['mode']> {
  return aiFromEnv() === null ? 'off' : (await loadWhatsAppAi(brand)).file.settings.mode;
}

/** Whether the message is still the last thing they said and the chat is still the AI's to answer. */
async function stillOurs(brand: string, message: IncomingMessage): Promise<WhatsAppMessage[] | null> {
  const messages = await messagesWith(brand, message.from);
  if (messages.filter((m) => m.direction === 'in').at(-1)?.id !== message.id) return null;
  if (await chatIsQuiet(brand, message.from, message.at)) return null;
  return hasStopped((await loadWhatsAppCrm(brand)).file, message.from) ? null : messages;
}

/** How long a number Meta would not describe is left alone before it is asked for again. */
const NUMBER_RETRY_MS = 10 * 60 * 1000;
/** The phone number behind each of our number ids, in digits. It never changes for an id, so it is asked for once. */
const knownNumbers = new Map<string, { digits: string | null; askAgainAt: number }>();

/** Empties what is remembered about our numbers. */
export const forgetNumbers = (): void => knownNumbers.clear();

async function digitsOfNumber(numbers: NumbersFile, entry: NumberEntry): Promise<string | null> {
  const known = knownNumbers.get(entry.phoneNumberId);
  if (known && (known.digits !== null || known.askAgainAt > Date.now())) return known.digits;
  const config = brandConfig(numbers, entry.brand);
  let digits: string | null = null;
  try {
    // Without the business account, which is not needed here and would be a second question to Meta.
    if (config) digits = digitsOf((await describeNumber({ phoneNumberId: config.phoneNumberId, token: config.token })).displayPhoneNumber) || null;
  } catch (error) {
    console.error(`whatsapp ai: ${entry.brand}: its phone number could not be read: ${describeError(error)}`);
  }
  knownNumbers.set(entry.phoneNumberId, { digits, askAgainAt: Date.now() + NUMBER_RETRY_MS });
  return digits;
}

/** Whether the one writing is another client's number that the AI answers for too. Answering it would be two robots talking to each other. */
async function isAnotherRobot(brand: string, contact: string): Promise<boolean> {
  const { file: numbers } = await loadWhatsAppNumbers();
  const isRobot = async (entry: NumberEntry): Promise<boolean> => (await loadWhatsAppAi(entry.brand)).file.settings.mode === 'auto' && (await digitsOfNumber(numbers, entry)) === contact;
  const found = await Promise.all(
    numbers.numbers
      .filter((entry) => entry.brand !== brand)
      // What is wrong with another client's file must not stop this client's answers.
      .map((entry) =>
        isRobot(entry).catch((error: unknown) => {
          console.error(`whatsapp ai: ${entry.brand}: could not look at its AI settings: ${describeError(error)}`);
          return false;
        }),
      ),
  );
  return found.includes(true);
}

const note = (brand: string, contact: string, action: AiLast['action'], now: number): Promise<unknown> =>
  changeAi(brand, (file) => ({ file: withChat(file, contact, ({ draft: _old, ...chat }) => ({ ...chat, last: { action, at: new Date(now).toISOString() } })), extra: null }));

const send = (config: WhatsAppConfig, contact: string, text: string, now: number): Promise<void> =>
  sendAndKeep({ direction: 'out', contact, type: 'text', text, at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId }, () => sendText(config, contact, text));

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * Takes the time a person would: reads, then types while WhatsApp shows it. Answers whether the chat is still ours to answer afterwards.
 * WHATSAPP_AI_PACE makes it slower or faster (1 is a person's pace, 0 answers at once).
 */
async function likeAPerson(brand: string, config: WhatsAppConfig, message: IncomingMessage, text: string): Promise<boolean> {
  const pace = numberFrom('WHATSAPP_AI_PACE', 1);
  const { read, type } = answerPace(message.text, text);
  await pause(read * pace);
  if (!(await stillOurs(brand, message))) return false;
  await showTyping(config, message.id).catch((error: unknown) => console.error(`whatsapp ai: ${brand}: typing could not be shown: ${describeError(error)}`));
  await pause(Math.min(type * pace, MAX_TYPING_MS));
  return (await stillOurs(brand, message)) !== null;
}

/** Gives the chat to the team. On automatic the customer is told, once, because the AI is quiet from here on. */
async function toPerson(brand: string, config: WhatsAppConfig, message: IncomingMessage, mode: AiSettings['mode'], tell: boolean): Promise<void> {
  const contact = message.from;
  if (mode === 'auto' && tell && !(await likeAPerson(brand, config, message, HANDOVER_REPLY))) return;
  const now = Date.now();
  await note(brand, contact, 'person', now);
  if (mode !== 'auto') return;
  await changeTeamFile(brand, (team) => ({ team: askForHuman(team, contact, now, 'AI'), extra: null }));
  if (tell) await send(config, contact, HANDOVER_REPLY, now);
}

async function answer(brand: string, config: WhatsAppConfig, message: IncomingMessage): Promise<void> {
  // People write in several short messages: wait a moment, then answer only the last one, with all of them read.
  await pause(numberFrom('WHATSAPP_AI_WAIT_MS', DEFAULT_WAIT_MS));
  const before = await stillOurs(brand, message);
  if (!before) return;
  const { file } = await loadWhatsAppAi(brand);
  const model = aiFromEnv();
  if (file.settings.mode === 'off' || !model) return;
  if (file.settings.mode === 'auto' && (await isAnotherRobot(brand, message.from))) {
    console.log(`whatsapp ai: ${brand}: not answered, the sender is another client whose AI answers by itself`);
    return;
  }
  if (FILES.has(message.type)) return toPerson(brand, config, message, file.settings.mode, true);
  const lately = (file.chats[message.from]?.sentAt ?? []).filter((at) => Date.parse(at) > Date.now() - DAY_MS);
  if (lately.length >= MAX_DAILY_ANSWERS) return toPerson(brand, config, message, file.settings.mode, false);
  if (!(await takeCall(brand, Date.now()))) {
    console.error(`whatsapp ai: ${brand}: the limit of ${monthlyCap()} questions this month is reached`);
    await note(brand, message.from, 'failed', Date.now());
    return;
  }
  let decision: Decision;
  try {
    decision = readDecision(await askModel(file.settings, transcriptOf(before), model), file.settings);
  } catch (error) {
    console.error(`whatsapp ai: ${brand}: no answer from the model: ${describeError(error)}`);
    await note(brand, message.from, 'failed', Date.now());
    return;
  }
  if (!(await stillOurs(brand, message))) return;
  // Read again: it may have been switched off, or to drafts, while the model was thinking.
  const { mode } = (await loadWhatsAppAi(brand)).file.settings;
  if (mode === 'off') return;
  if (decision.action === 'person') return toPerson(brand, config, message, mode, true);
  const { action, text } = decision;
  // Switched off or to drafts while "typing": the answer is dropped, and what they wrote waits for the team.
  if (mode === 'auto' && (!(await likeAPerson(brand, config, message, text)) || (await loadWhatsAppAi(brand)).file.settings.mode !== 'auto')) return;
  const now = Date.now();
  const last: AiLast = { action, at: new Date(now).toISOString() };
  if (mode === 'draft') {
    await changeAi(brand, (current) => ({ file: withChat(current, message.from, (chat) => ({ ...chat, last, draft: { id: randomUUID(), text, action, answers: message.id, at: last.at } })), extra: null }));
    return;
  }
  await send(config, message.from, text, now);
  await changeAi(brand, (current) => ({ file: withChat(current, message.from, ({ draft: _old, ...chat }) => ({ ...chat, last, sentAt: [...lately, last.at] })), extra: null }));
}

const working = new Set<Promise<void>>();

/** Starts on an answer and comes back at once; what goes wrong is logged. */
export function startAiAnswer(brand: string, config: WhatsAppConfig, message: IncomingMessage): void {
  if (!READABLE.has(message.type) && !FILES.has(message.type)) return;
  const work: Promise<void> = answer(brand, config, message)
    .catch((error: unknown) => console.error(`whatsapp ai: ${message.id}: ${describeError(error)}`))
    .finally(() => working.delete(work));
  working.add(work);
}

/** Resolves when no answer is being worked on, for tests. */
export async function aiIdle(): Promise<void> {
  while (working.size > 0) await Promise.all(working);
}

const GONE = 'That draft is no longer there. Refresh to see the chat.';

/** Sends a draft, as it is or as the person changed it. The chat stays the AI's: approving its words is not taking over. */
export async function sendAiDraft(brand: string, input: { contact?: unknown; id?: unknown; text?: unknown }, now: number): Promise<void> {
  const contact = words(input.contact);
  const text = words(input.text);
  if (!text) throw new AiError('Write a message first.');
  if (text.length > MAX_TEXT_LENGTH) throw new AiError(`The message is too long (the limit is ${MAX_TEXT_LENGTH} characters).`);
  const config = brandConfig((await loadWhatsAppNumbers()).file, brand);
  if (!config) throw new AiError('WhatsApp is not set up for this client: its number or access token is missing.', 409);
  const messages = await messagesWith(brand, contact);
  if (windowLeftMs({ messages }, contact, now) <= 0) throw new AiError('WhatsApp only allows a free-form reply for 24 hours after the customer writes. Use an approved template.', 409);
  // Taken out before it is sent, so two presses send it once; put back when WhatsApp refuses it.
  const { extra: draft } = await changeAi(brand, (file) => {
    const found = waitingDraft(file.chats[contact], messages);
    if (!found || found.id !== input.id) throw new AiError(GONE, 409);
    return { file: withChat(file, contact, ({ draft: _taken, ...chat }) => chat), extra: found };
  });
  try {
    await send(config, contact, text, now);
  } catch (error) {
    await changeAi(brand, (file) => ({ file: withChat(file, contact, (chat) => ({ draft, ...chat })), extra: null }));
    throw error;
  }
}

export async function discardAiDraft(brand: string, input: { contact?: unknown; id?: unknown }): Promise<void> {
  const contact = words(input.contact);
  await changeAi(brand, (file) => {
    if (!file.chats[contact]?.draft || file.chats[contact].draft.id !== input.id) throw new AiError(GONE, 409);
    return { file: withChat(file, contact, ({ draft: _dropped, ...chat }) => chat), extra: null };
  });
}

const words = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const MAX_TRY_LINES = 20;

/** Asks the AI what it would answer in a pretend chat. Nothing is sent or kept but the count of questions. */
export async function tryAi(brand: string, conversation: unknown, now: number): Promise<Decision> {
  const lines = (Array.isArray(conversation) ? conversation : []).slice(-MAX_TRY_LINES).flatMap((line: unknown): Line[] => {
    const { from, text } = (line ?? {}) as { from?: unknown; text?: unknown };
    const said = words(text).slice(0, 1_500);
    return said && (from === 'customer' || from === 'us') ? [{ from, text: said }] : [];
  });
  if (lines.at(-1)?.from !== 'customer') throw new AiError('Write a message first.');
  const model = aiFromEnv();
  if (!model) throw new AiError('AI replies are not set up on this server yet.', 409);
  const { settings } = (await loadWhatsAppAi(brand)).file;
  if (settings.knowledge === '') throw new AiError('Write and save what the AI should know first.');
  if (!(await takeCall(brand, now))) throw new AiError(`This month's limit of ${monthlyCap()} AI answers is reached.`, 429);
  try {
    return readDecision(await askModel(settings, lines, model), settings);
  } catch (error) {
    console.error(`whatsapp ai: ${brand}: trying it failed: ${describeError(error)}`);
    throw new AiError('The AI did not answer. Try again in a moment.', 502);
  }
}
