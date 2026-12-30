/**
 * The WhatsApp screen's data and replies. Called only by the dashboard server (EDIT_SECRET).
 *
 * Everything is per client: each client has one WhatsApp number (lib/whatsapp-numbers.ts), and its conversations, window, campaign codes,
 * assignments and saved replies are its own. `brand` is the client's name, or "unassigned" for conversations on a number no client owns.
 *
 * GET  /api/whatsapp?brand=x          That client's conversations, newest messages and campaign-code counts, its number, and the list of clients.
 * GET  /api/whatsapp?brand=x&check=1  The same, plus what Meta says about its number (name, quality rating, connected or not).
 * POST /api/whatsapp                  {"brand", "to": "919800000000", "text": "..."}  A free-form reply, only inside the customer's 24-hour window.
 *                                     {"brand", "action": "sendTemplate", "to", "templateId", "params", "fallbacks"?}   An approved template to one person, window open or closed.
 *                                     {"brand", "action": "resolve" | "reopen", "contact", "by", "note"? (resolve)}   Close or reopen a conversation.
 *                                     {"brand", "action": "assign", "contact", "assignee" (or null for nobody), "note"?, "by"}
 *                                     {"brand", "action": "saveReply", "title", "text"}  /  {"action": "deleteReply", "id"}   That client's saved replies.
 *                                     {"brand", "action": "markRead", "contact"}  /  {"action": "updateReply", "id", "title", "text"}
 *                                     {"brand", "action": "releaseMember", "assignee", "by"}   A person left: their conversations are unassigned.
 *                                     {"brand", "action": "setInboxSettings", "reopenToAgent"?, "pauseBot"?, "autoAssign"?, "agents"?}
 *                                     multipart form: brand, to, file, caption?, by?   One file, only inside the 24-hour window.
 *                                     {"action": "setNumber", "brand", "phoneNumberId", "wabaId"?, "token"?}  /  {"action": "removeNumber", "brand"}
 */
import { describeError, isAuthorized, json } from '../lib/http.js';
import { inTurn } from '../lib/in-turn.js';
import { EditError } from '../lib/overrides.js';
import { keepSent } from '../lib/whatsapp-keep.js';
import { allBrands } from '../lib/clients.js';
import { BLOCKED_MESSAGE } from '../lib/whatsapp-block-guard.js';
import { addSent as countSent, bulkLeft, capLeft, cleanOfferEnd, cleanSendMedia, CrmError, dailyCap, fillParams, hasStopped, isBlocked, templateById } from '../lib/whatsapp-crm.js';
import { changeCrm } from './_crm/change-crm.js';
import { parseKey } from '../lib/crypto.js';
import { scheduleData } from '../lib/schedule-source.js';
import { parseSchedule } from '../lib/schedule.js';
import { loadClients, loadWhatsApp, loadWhatsAppCrm, loadWhatsAppNumbers, loadWhatsAppTeam, saveWhatsApp, saveWhatsAppNumbers, saveWhatsAppTeam, storeConfigured } from '../lib/store.js';
import {
  BRAND,
  configFor,
  NumbersError,
  numberOfBrand,
  publicNumbers,
  removeNumber,
  scopeMessages,
  setNumber,
  UNASSIGNED,
  type NumbersFile,
} from '../lib/whatsapp-numbers.js';
import {
  addQuickReply,
  assignChat,
  autoAssign,
  deleteQuickReply,
  effectiveAssignee,
  handBack,
  humanHasTakenOver,
  takeOver,
  inboxSettingsOf,
  isResolved,
  markRead,
  recordHumanReply,
  releaseMember,
  reopenChat,
  resolveChat,
  setInboxSettings,
  TeamError,
  unreadCount,
  updateQuickReply,
  type TeamFile,
} from '../lib/whatsapp-team.js';
import {
  addSent,
  conversations,
  describeNumber,
  fileKindOf,
  isSendableNumber,
  isTokenError,
  leadCounts,
  MAX_CAPTION_LENGTH,
  MAX_SEND_VIDEO_BYTES,
  MAX_TEXT_LENGTH,
  sendFreeForm,
  sendTemplate,
  sendText,
  TOKEN_EXPIRED_MESSAGE,
  uploadMedia,
  WHATSAPP_TURN,
  whatsappConfig,
  windowLeftMs,
  type NumberInfo,
  type WhatsAppConfig,
  type WhatsAppFile,
  withSavedNames,
} from '../lib/whatsapp.js';
import { renderTemplate } from '../lib/whatsapp-template-shape.js';
import { maxBytesFor, resolveMedia, tooBigWords } from '../lib/whatsapp-files.js';
import { sequencePlaces, type SequencePlace } from '../lib/whatsapp-sequences.js';

const MAX_BODY_BYTES = 16 * 1024;
/** A file and its form around it. */
const MAX_FILE_BODY_BYTES = MAX_SEND_VIDEO_BYTES + 64 * 1024;
const MESSAGES_SHOWN = 300;
const MAX_PARAM_LENGTH = 1024;
/** The queue the team file's read-change-save waits in, apart from the messages' own. */
const TEAM_TURN = 'whatsapp:team';
const NUMBERS_TURN = 'whatsapp:numbers';
const plannedBrands = (): string[] => parseSchedule(scheduleData).map((p) => p.brand ?? 'default');

/** Every client that can have a number: the planned ones and the ones added in the dashboard. */
async function knownBrands(): Promise<Set<string>> {
  return allBrands(plannedBrands(), (await loadClients()).file);
}

/** The team's file of a scope: a client's own, or the original one for conversations no client owns. */
const teamScope = (brand: string): string | null => (brand === UNASSIGNED ? null : brand);

/** Reads the `brand` of a request: a client that exists, or "unassigned". */
async function readScope(value: unknown): Promise<{ brand: string } | Response> {
  if (typeof value !== 'string' || (value !== UNASSIGNED && !BRAND.test(value))) return json(400, { error: 'Pick a client first.' });
  if (value !== UNASSIGNED && !(await knownBrands()).has(value)) return json(400, { error: `unknown client "${value}"` });
  return { brand: value };
}

/** What a scope sends with: its client's number, else (for conversations no client owns) the server's own number. */
function configOf(brand: string, numbers: NumbersFile): WhatsAppConfig | null {
  if (brand === UNASSIGNED) return whatsappConfig();
  const entry = numberOfBrand(numbers, brand);
  return entry ? configFor(entry, parseKey(process.env['CHANNEL_KEY'])) : null;
}

const TEAM_ACTIONS = ['resolve', 'reopen', 'assign', 'takeOver', 'handBack', 'markRead', 'saveReply', 'updateReply', 'deleteReply', 'releaseMember', 'setInboxSettings'] as const;
/** The actions about one conversation, which must be one this client has. */
const CONVERSATION_ACTIONS: ReadonlySet<string> = new Set(['resolve', 'reopen', 'assign', 'takeOver', 'handBack', 'markRead']);
type TeamAction = (typeof TEAM_ACTIONS)[number];
const isTeamAction = (value: string): value is TeamAction => (TEAM_ACTIONS as readonly string[]).includes(value);

function applyTeamAction(action: TeamAction, team: TeamFile, body: Record<string, unknown>, now: number): { team: TeamFile; extra: Record<string, unknown> } {
  switch (action) {
    case 'resolve':
      return { team: resolveChat(team, body['contact'], body['by'], now, body['note']), extra: {} };
    case 'reopen':
      return { team: reopenChat(team, body['contact'], body['by'], now), extra: {} };
    case 'assign':
      return { team: assignChat(team, body['contact'], body['assignee'] ?? null, body['by'], now, body['note']), extra: {} };
    case 'takeOver':
      return { team: takeOver(team, body['contact'], body['by'], now), extra: {} };
    case 'handBack':
      return { team: handBack(team, body['contact'], body['by'], now), extra: {} };
    case 'saveReply': {
      const added = addQuickReply(team, body['title'], body['text']);
      return { team: added.team, extra: { reply: added.reply } };
    }
    case 'deleteReply':
      return { team: deleteQuickReply(team, body['id']), extra: {} };
    case 'updateReply':
      return { team: updateQuickReply(team, body['id'], body['title'], body['text']), extra: {} };
    case 'markRead':
      return { team: markRead(team, body['contact'], now), extra: {} };
    case 'releaseMember':
      return { team: releaseMember(team, body['assignee'], body['by'], now), extra: {} };
    case 'setInboxSettings':
      return { team: setInboxSettings(team, body, now), extra: {} };
  }
}

/** One read-change-save of a scope's team file, waiting its turn and trying again when another save won. A change that changes nothing is not saved. */
export function changeTeamFile<T>(brand: string, change: (file: TeamFile) => { team: TeamFile; extra: T }): Promise<{ team: TeamFile; extra: T }> {
  return inTurn(`${TEAM_TURN}:${brand}`, async () => {
    for (let attempt = 1; ; attempt++) {
      const { file, etag } = await loadWhatsAppTeam(teamScope(brand));
      const changed = change(file);
      if (changed.team === file) return changed;
      try {
        await saveWhatsAppTeam(teamScope(brand), changed.team, etag);
        return changed;
      } catch (error) {
        if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
        throw error;
      }
    }
  });
}

/** Resolve, reopen, assign and the saved replies: the team's own bookkeeping. Nothing here is sent to a customer. */
async function changeTeam(action: TeamAction, brand: string, body: Record<string, unknown>, now: number): Promise<Response> {
  try {
    if (CONVERSATION_ACTIONS.has(action)) {
      const [{ file }, { file: numbers }] = await Promise.all([loadWhatsApp(), loadWhatsAppNumbers()]);
      if (!scopeMessages(file, numbers, brand).messages.some((m) => m.contact === body['contact'])) throw new TeamError('There is no such conversation.', 404);
    }
    const { extra } = await changeTeamFile(brand, (file) => applyTeamAction(action, file, body, now));
    return json(200, { ok: true, ...extra });
  } catch (error) {
    if (error instanceof TeamError) return json(error.status, { error: error.message });
    console.error(`whatsapp: ${action} failed: ${describeError(error)}`);
    return json(500, { error: 'The change could not be saved.' });
  }
}

/**
 * A person sent something from the inbox (`by` says who): the bot steps back and an unassigned conversation becomes theirs.
 * The message has gone by now, so a note that cannot be saved is only logged.
 */
async function notePersonSent(brand: string, contact: string, by: unknown, now: number, lastInboundAt: string | null): Promise<void> {
  if (typeof by !== 'string' || by === '') return;
  await changeTeamFile(brand, (file) => ({ team: recordHumanReply(file, contact, by, now, lastInboundAt), extra: null })).catch((error: unknown) =>
    console.error(`whatsapp: could not note a reply of ${brand}: ${describeError(error)}`),
  );
}

const lastInboundOf = (file: WhatsAppFile, contact: string): string | null => file.messages.reduce<string | null>((latest, m) => (m.direction === 'in' && m.contact === contact && (latest === null || m.at > latest) ? m.at : latest), null);

/** One file from the inbox: uploaded to Meta, then sent with its caption. Only inside the 24-hour window, like a written reply. */
async function sendFile(request: Request): Promise<Response> {
  if (Number(request.headers.get('content-length') ?? 0) > MAX_FILE_BODY_BYTES) return json(413, { error: 'A video can be at most 16 MB.' });
  const form = await request.formData().catch(() => null);
  const file = form?.get('file');
  if (!form || !(file instanceof File) || file.size === 0) return json(400, { error: 'Choose a file to send.' });
  const scope = await readScope(form.get('brand') ?? UNASSIGNED);
  if (scope instanceof Response) return scope;
  const to = String(form.get('to') ?? '').trim();
  const caption = String(form.get('caption') ?? '').trim();
  const kind = fileKindOf(file.type);
  if (!isSendableNumber(to)) return json(400, { error: 'The number must be digits only with the country code, such as 919800000000.' });
  if (!kind) return json(400, { error: 'WhatsApp does not take this kind of file. Send a JPG or PNG picture, an MP4 video, a sound, a PDF or an office document.' });
  if (file.size > maxBytesFor(file.type)) return json(413, { error: tooBigWords(file.type) });
  if (caption.length > MAX_CAPTION_LENGTH) return json(400, { error: `Words with a file can be at most ${MAX_CAPTION_LENGTH} characters.` });

  const now = Date.now();
  const [{ file: kept }, { file: numbers }] = await Promise.all([loadWhatsApp(), loadWhatsAppNumbers()]);
  const config = safeConfig(scope.brand, numbers);
  if (!config) return json(503, { error: 'WhatsApp is not set up for this client: its number or access token is missing.' });
  const scoped: WhatsAppFile = { messages: kept.messages.filter((m) => m.phoneNumberId === config.phoneNumberId) };
  if (windowLeftMs(scoped, to, now) <= 0) return json(409, { error: 'WhatsApp only allows a file for 24 hours after the customer writes.', code: 'WINDOW_CLOSED' });

  const name = file.name.slice(0, 200) || 'file';
  const words = kind === 'audio' ? '' : caption;
  let id: string;
  let mediaId: string;
  try {
    mediaId = await uploadMedia(config, file, name);
    id = await sendFreeForm(config, to, 'send file', { type: kind, [kind]: { id: mediaId, ...(words ? { caption: words } : {}), ...(kind === 'document' ? { filename: name } : {}) } });
  } catch (error) {
    if (error instanceof CrmError) return json(error.status, { error: error.message });
    if (isTokenError(error)) return json(409, { error: TOKEN_EXPIRED_MESSAGE });
    console.error(`whatsapp: send file failed: ${describeError(error)}`);
    return json(502, { error: 'WhatsApp did not accept the file. Try again, or try a smaller or different file.' });
  }
  await keepSent({ id, direction: 'out', contact: to, type: kind, text: words ? `[${kind}] ${words}` : `[${kind}]`, at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId, status: 'sent', media: { id: mediaId, mime: file.type, name } });
  await notePersonSent(scope.brand, to, form.get('by'), now, lastInboundOf(scoped, to));
  return json(200, { ok: true, id });
}

/** The longest name kept with a message we sent. */
const MAX_CONTACT_NAME = 60;

/**
 * Sends one approved template to one person from the chat: the way to reach someone whose 24-hour window has closed. The rules of a
 * campaign hold: nobody who sent STOP or said no, a marketing template only to someone who agreed, and within the daily limit.
 */
async function sendApprovedTemplate(brand: string, body: Record<string, unknown>, now: number): Promise<Response> {
  const to = typeof body['to'] === 'string' ? body['to'].trim() : '';
  if (!isSendableNumber(to)) return json(400, { error: 'The number must be digits only with the country code, such as 919800000000.' });
  const values = body['params'] ?? [];
  const backups = body['fallbacks'] ?? {};
  if (!Array.isArray(values) || !values.every((v): v is string => typeof v === 'string' && v.length <= MAX_PARAM_LENGTH)) return json(400, { error: `Each value can be at most ${MAX_PARAM_LENGTH} characters.` });
  if (typeof backups !== 'object' || backups === null || Array.isArray(backups) || !Object.values(backups).every((v) => typeof v === 'string' && v.length <= 100)) return json(400, { error: 'Each backup word can be at most 100 characters.' });
  if (brand === UNASSIGNED) return json(400, { error: 'Pick a client first.' });
  try {
    const [{ file: numbers }, { file: crm }] = await Promise.all([loadWhatsAppNumbers(), loadWhatsAppCrm(brand)]);
    const config = safeConfig(brand, numbers);
    if (!config) return json(503, { error: 'WhatsApp is not set up for this client: its number or access token is missing.' });
    const template = templateById(crm, body['templateId']);
    if (template.status !== 'approved') return json(409, { error: 'Only a template WhatsApp has approved can be sent.' });
    if (template.unsendable) return json(409, { error: `That template cannot be sent from here. ${template.unsendable}` });
    const contact = crm.contacts.find((c) => c.phone === to);
    if (isBlocked(crm, to)) return json(409, { error: BLOCKED_MESSAGE });
    // A login code is asked for by the person it goes to, so an earlier STOP does not lock them out of their account.
    if (template.category !== 'AUTHENTICATION' && (hasStopped(crm, to) || contact?.optIn === 'no')) return json(409, { error: 'This person asked not to be messaged, so nothing was sent.' });
    if (template.category === 'MARKETING' && contact?.optIn !== 'yes') return json(409, { error: 'A marketing template goes only to someone who agreed. Mark them as agreed in Contacts, or choose a utility template.' });
    const cap = dailyCap(process.env, crm.metaLimit);
    if ((template.category === 'MARKETING' ? bulkLeft(crm, cap, now) : capLeft(crm, cap, now)) <= 0) return json(429, { error: `Today's limit of ${cap} messages is reached. Try again tomorrow.` });
    const person = contact ?? { id: 'chat', phone: to, groups: [], optIn: 'unknown' as const, source: 'manual' as const, createdAt: new Date(now).toISOString() };
    const media = await resolveMedia(config, brand, cleanSendMedia(body['media']), now);
    const offerEndsAt = template.offer?.expires ? cleanOfferEnd(body['offerEndsAt']) : undefined;
    const extras = { media, ...(offerEndsAt === undefined ? {} : { offerEndsAt }) };
    const params = fillParams(template, values, person, backups as Record<string, string>, extras, now);
    const id = await sendTemplate(config, to, template.name, template.language, params, template, extras);
    const words = `[template: ${template.name}] ${renderTemplate(template, params)}`;
    const contactName = typeof body['contactName'] === 'string' ? body['contactName'].trim().slice(0, MAX_CONTACT_NAME) : '';
    await keepSent({ id, direction: 'out', contact: to, ...(contactName ? { contactName } : {}), type: 'template', text: words, at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId, status: 'sent' });
    // The message has gone: a count that cannot be saved is logged, never reported as a failed send.
    await changeCrm(brand, (current) => ({ crm: countSent(current, 1, now), extra: null })).catch((error: unknown) => console.error(`whatsapp: could not count a template of ${brand}: ${describeError(error)}`));
    const messages = await loadWhatsApp();
    await notePersonSent(brand, to, body['by'], now, lastInboundOf(messages.file, to));
    return json(200, { ok: true, id });
  } catch (error) {
    if (error instanceof CrmError) return json(error.status, { error: error.message });
    if (isTokenError(error)) return json(409, { error: TOKEN_EXPIRED_MESSAGE });
    console.error(`whatsapp: sendTemplate failed: ${describeError(error)}`);
    return json(502, { error: 'WhatsApp did not accept the message. Try again, and check the template if it keeps failing.' });
  }
}

function denied(request: Request): Response | null {
  if (!isAuthorized(request, process.env['EDIT_SECRET'])) return json(401, { error: 'unauthorized' });
  if (!storeConfigured()) return json(503, { error: 'storage is not set up' });
  return null;
}

/** What is set up, by name only: a value is never sent to the screen. */
function setupOf(config: WhatsAppConfig | null): { send: boolean; webhook: boolean; waba: boolean } {
  return {
    send: config !== null,
    webhook: Boolean(process.env['WHATSAPP_WEBHOOK_VERIFY_TOKEN']) && Boolean(process.env['WHATSAPP_APP_SECRET'] || process.env['FACEBOOK_APP_SECRET']),
    waba: Boolean(config?.wabaId),
  };
}

/** Reads the scope's sending details; a number whose saved token cannot be read counts as not set up. */
function safeConfig(brand: string, numbers: NumbersFile): WhatsAppConfig | null {
  try {
    return configOf(brand, numbers);
  } catch (error) {
    console.error(`whatsapp: could not read the sending details of ${brand}: ${describeError(error)}`);
    return null;
  }
}

/** Gives a client its number or takes it away. Nothing is sent to anyone, so this does not wait for the publishing switch. */
async function changeNumber(action: 'setNumber' | 'removeNumber', body: Record<string, unknown>): Promise<Response> {
  try {
    const scope = await readScope(body['brand']);
    if (scope instanceof Response) return scope;
    if (scope.brand === UNASSIGNED) throw new NumbersError('Pick a client first.');
    await inTurn(NUMBERS_TURN, async () => {
      for (let attempt = 1; ; attempt++) {
        const { file, etag } = await loadWhatsAppNumbers();
        const changed =
          action === 'removeNumber'
            ? removeNumber(file, scope.brand)
            : setNumber(file, { brand: scope.brand, phoneNumberId: body['phoneNumberId'], wabaId: body['wabaId'], token: body['token'], pin: body['pin'] }, parseKeyFor(body['token'] || body['pin']));
        try {
          await saveWhatsAppNumbers(changed, etag);
          return;
        } catch (error) {
          if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
          throw error;
        }
      }
    });
    return json(200, { ok: true });
  } catch (error) {
    if (error instanceof NumbersError) return json(error.status, { error: error.message });
    console.error(`whatsapp: ${action} failed: ${describeError(error)}`);
    return json(500, { error: 'The change could not be saved.' });
  }
}

/** The key that protects saved tokens. It is needed only when a token is being saved, so the free test number can be given to a client without it. */
function parseKeyFor(token: unknown): Buffer {
  if (token === undefined || token === null || token === '') return Buffer.alloc(32);
  try {
    return parseKey(process.env['CHANNEL_KEY']);
  } catch {
    throw new NumbersError('The server cannot keep an access token safely yet (its encryption key is not set).', 503);
  }
}

interface ClientRow {
  brand: string;
  phoneNumberId: string | null;
  conversations: number;
}

export async function GET(request: Request): Promise<Response> {
  const refused = denied(request);
  if (refused) return refused;
  const now = Date.now();
  const url = new URL(request.url);
  const scope = await readScope(url.searchParams.get('brand') ?? UNASSIGNED);
  if (scope instanceof Response) return scope;

  const [{ file }, { file: numbers }, { file: team }, brands] = await Promise.all([
    loadWhatsApp(),
    loadWhatsAppNumbers(),
    loadWhatsAppTeam(teamScope(scope.brand)),
    knownBrands(),
  ]);
  const scoped = scopeMessages(file, numbers, scope.brand);
  const listed = conversations(scoped, now);
  const byContact = new Map<string, WhatsAppFile['messages']>();
  for (const m of scoped.messages) byContact.set(m.contact, [...(byContact.get(m.contact) ?? []), m]);
  // New conversations are shared out when the inbox is read. A save that fails leaves them unassigned until the next read.
  const firstInbound = listed.map((c) => ({ contact: c.contact, firstInboundAt: byContact.get(c.contact)?.find((m) => m.direction === 'in')?.at ?? null })).reverse();
  const shared = autoAssign(team, firstInbound, now) === team
    ? team
    : await changeTeamFile(scope.brand, (current) => ({ team: autoAssign(current, firstInbound, now), extra: null })).then(
        (done) => done.team,
        (error: unknown) => {
          console.error(`whatsapp: could not share out the conversations of ${scope.brand}: ${describeError(error)}`);
          return team;
        },
      );
  const wanted = url.searchParams.get('contact');
  const book = scope.brand === UNASSIGNED ? null : (await loadWhatsAppCrm(scope.brand)).file;
  const inSequence = book === null ? new Map<string, SequencePlace>() : sequencePlaces(book);

  let number: NumberInfo | null = null;
  let numberError: string | null = null;
  const config = safeConfig(scope.brand, numbers);
  if (url.searchParams.get('check') === '1' && config) {
    try {
      number = await describeNumber(config);
    } catch (error) {
      numberError = describeError(error);
      console.error(`whatsapp: could not read the number of ${scope.brand}: ${numberError}`);
    }
  }

  const clients: ClientRow[] = [...brands].sort().map((brand) => ({
    brand,
    phoneNumberId: numberOfBrand(numbers, brand)?.phoneNumberId ?? null,
    conversations: conversations(scopeMessages(file, numbers, brand), now).length,
  }));
  const loose = conversations(scopeMessages(file, numbers, UNASSIGNED), now).length;

  return json(200, {
    brand: scope.brand,
    setup: setupOf(config),
    number,
    numberError: numberError === null ? null : 'Meta did not answer for the number. Check the access token and the phone number id.',
    clientNumber: publicNumbers(numbers).find((n) => n.brand === scope.brand) ?? null,
    clients,
    unassigned: loose,
    conversations: withSavedNames(listed, book?.contacts ?? []).map((c) => ({
      ...c,
      status: isResolved(shared.chats[c.contact], c.lastInboundAt) ? 'resolved' : 'open',
      assignee: effectiveAssignee(shared, c.contact, c.lastInboundAt),
      unread: unreadCount(byContact.get(c.contact) ?? [], shared.chats[c.contact]),
      events: shared.chats[c.contact]?.events ?? [],
      // Whether automatic replies stay quiet for this person now.
      botPaused: effectiveAssignee(shared, c.contact, c.lastInboundAt) !== null || humanHasTakenOver(shared, c.contact),
      ...(inSequence.has(c.contact) ? { sequence: inSequence.get(c.contact) } : {}),
    })),
    quickReplies: shared.quickReplies,
    inbox: inboxSettingsOf(shared),
    // One person's messages are all that is kept of them; picking them out after cutting the list would leave an older chat empty.
    messages: wanted === null ? scoped.messages.slice(-MESSAGES_SHOWN) : (byContact.get(wanted) ?? []),
    leads: leadCounts(scoped),
  });
}

export async function POST(request: Request): Promise<Response> {
  const refused = denied(request);
  if (refused) return refused;
  if (request.headers.get('content-type')?.startsWith('multipart/form-data')) return sendFile(request);
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return json(413, { error: 'request too large' });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const action = typeof body?.['action'] === 'string' ? body['action'] : 'send';
  if (action === 'setNumber' || action === 'removeNumber') return changeNumber(action, body ?? {});

  const scope = await readScope(body?.['brand'] ?? UNASSIGNED);
  if (scope instanceof Response) return scope;
  if (action === 'sendTemplate') return sendApprovedTemplate(scope.brand, body ?? {}, Date.now());
  if (action !== 'send') {
    if (!isTeamAction(action)) return json(400, { error: 'That action is not known.' });
    return changeTeam(action, scope.brand, body ?? {}, Date.now());
  }
  const to = typeof body?.['to'] === 'string' ? body['to'].trim() : '';
  const text = typeof body?.['text'] === 'string' ? body['text'].trim() : '';
  if (!isSendableNumber(to)) return json(400, { error: 'The number must be digits only with the country code, such as 919800000000.' });
  if (!text) return json(400, { error: 'Write a message first.' });
  if (text.length > MAX_TEXT_LENGTH) return json(400, { error: `The message is too long (the limit is ${MAX_TEXT_LENGTH} characters).` });

  const now = Date.now();
  const [{ file }, { file: numbers }] = await Promise.all([loadWhatsApp(), loadWhatsAppNumbers()]);
  const config = safeConfig(scope.brand, numbers);
  if (!config) return json(503, { error: 'WhatsApp is not set up for this client: its number or access token is missing.' });
  const scoped: WhatsAppFile = { messages: file.messages.filter((m) => m.phoneNumberId === config.phoneNumberId) };
  if (windowLeftMs(scoped, to, now) <= 0) {
    return json(409, { error: 'WhatsApp only allows a free-form reply for 24 hours after the customer writes. Ask them to message first, or use an approved template.', code: 'WINDOW_CLOSED' });
  }

  let id: string;
  try {
    id = await sendText(config, to, text);
  } catch (error) {
    if (error instanceof CrmError) return json(error.status, { error: error.message });
    if (isTokenError(error)) return json(409, { error: TOKEN_EXPIRED_MESSAGE });
    console.error(`whatsapp: send failed: ${describeError(error)}`);
    return json(502, { error: 'WhatsApp did not accept the message. Try again, and check the access token if it keeps failing.' });
  }

  await keepSent({ id, direction: 'out', contact: to, type: 'text', text, at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId, status: 'sent' });
  await notePersonSent(scope.brand, to, body?.['by'], now, lastInboundOf(scoped, to));
  return json(200, { ok: true, id });
}
