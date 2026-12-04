/**
 * The WhatsApp screen's data and replies. Called only by the dashboard server (EDIT_SECRET).
 *
 * Everything is per client: each client has one WhatsApp number (lib/whatsapp-numbers.ts), and its conversations, window, campaign codes,
 * assignments and saved replies are its own. `brand` is the client's name, or "unassigned" for conversations on a number no client owns.
 *
 * GET  /api/whatsapp?brand=x          That client's conversations, newest messages and campaign-code counts, its number, and the list of clients.
 * GET  /api/whatsapp?brand=x&check=1  The same, plus what Meta says about its number (name, quality rating, connected or not).
 * POST /api/whatsapp                  {"brand", "to": "919800000000", "text": "..."}  A free-form reply, only inside the customer's 24-hour window.
 *                                     {"brand", "action": "resolve" | "reopen", "contact", "by"}   Close or reopen a conversation.
 *                                     {"brand", "action": "assign", "contact", "assignee" (or null for nobody), "by"}
 *                                     {"brand", "action": "saveReply", "title", "text"}  /  {"action": "deleteReply", "id"}   That client's saved replies.
 *                                     {"action": "setNumber", "brand", "phoneNumberId", "wabaId"?, "token"?}  /  {"action": "removeNumber", "brand"}
 */
import { describeError, isAuthorized, json } from '../lib/http.js';
import { inTurn } from '../lib/in-turn.js';
import { EditError } from '../lib/overrides.js';
import { allBrands } from '../lib/clients.js';
import { parseKey } from '../lib/crypto.js';
import { scheduleData } from '../lib/schedule-source.js';
import { parseSchedule } from '../lib/schedule.js';
import { loadClients, loadWhatsApp, loadWhatsAppNumbers, loadWhatsAppTeam, saveWhatsApp, saveWhatsAppNumbers, saveWhatsAppTeam, storeConfigured } from '../lib/store.js';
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
import { addQuickReply, assignChat, deleteQuickReply, isResolved, reopenChat, resolveChat, TeamError, type TeamFile } from '../lib/whatsapp-team.js';
import {
  addSent,
  conversations,
  describeNumber,
  isSendableNumber,
  leadCounts,
  MAX_TEXT_LENGTH,
  sendText,
  WHATSAPP_TURN,
  whatsappConfig,
  windowLeftMs,
  type NumberInfo,
  type WhatsAppConfig,
  type WhatsAppFile,
} from '../lib/whatsapp.js';

const MAX_BODY_BYTES = 16 * 1024;
const MESSAGES_SHOWN = 300;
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

const TEAM_ACTIONS = ['resolve', 'reopen', 'assign', 'saveReply', 'deleteReply'] as const;
type TeamAction = (typeof TEAM_ACTIONS)[number];
const isTeamAction = (value: string): value is TeamAction => (TEAM_ACTIONS as readonly string[]).includes(value);

function applyTeamAction(action: TeamAction, team: TeamFile, body: Record<string, unknown>, now: number): { team: TeamFile; extra: Record<string, unknown> } {
  switch (action) {
    case 'resolve':
      return { team: resolveChat(team, body['contact'], body['by'], now), extra: {} };
    case 'reopen':
      return { team: reopenChat(team, body['contact'], body['by'], now), extra: {} };
    case 'assign':
      return { team: assignChat(team, body['contact'], body['assignee'] ?? null, body['by'], now), extra: {} };
    case 'saveReply': {
      const added = addQuickReply(team, body['title'], body['text']);
      return { team: added.team, extra: { reply: added.reply } };
    }
    case 'deleteReply':
      return { team: deleteQuickReply(team, body['id']), extra: {} };
  }
}

/** Resolve, reopen, assign and the saved replies: the team's own bookkeeping. Nothing here is sent to a customer. */
async function changeTeam(action: TeamAction, brand: string, body: Record<string, unknown>, now: number): Promise<Response> {
  try {
    if (action === 'resolve' || action === 'reopen' || action === 'assign') {
      const [{ file }, { file: numbers }] = await Promise.all([loadWhatsApp(), loadWhatsAppNumbers()]);
      if (!scopeMessages(file, numbers, brand).messages.some((m) => m.contact === body['contact'])) throw new TeamError('There is no such conversation.', 404);
    }
    const extra = await inTurn(`${TEAM_TURN}:${brand}`, async () => {
      for (let attempt = 1; ; attempt++) {
        const { file, etag } = await loadWhatsAppTeam(teamScope(brand));
        const changed = applyTeamAction(action, file, body, now);
        try {
          await saveWhatsAppTeam(teamScope(brand), changed.team, etag);
          return changed.extra;
        } catch (error) {
          if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
          throw error;
        }
      }
    });
    return json(200, { ok: true, ...extra });
  } catch (error) {
    if (error instanceof TeamError) return json(error.status, { error: error.message });
    console.error(`whatsapp: ${action} failed: ${describeError(error)}`);
    return json(500, { error: 'The change could not be saved.' });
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
            : setNumber(file, { brand: scope.brand, phoneNumberId: body['phoneNumberId'], wabaId: body['wabaId'], token: body['token'] }, parseKeyFor(body['token']));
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
    conversations: conversations(scoped, now).map((c) => ({
      ...c,
      status: isResolved(team.chats[c.contact], c.lastInboundAt) ? 'resolved' : 'open',
      assignee: team.chats[c.contact]?.assignee ?? null,
    })),
    quickReplies: team.quickReplies,
    messages: scoped.messages.slice(-MESSAGES_SHOWN),
    leads: leadCounts(scoped),
  });
}

export async function POST(request: Request): Promise<Response> {
  const refused = denied(request);
  if (refused) return refused;
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return json(413, { error: 'request too large' });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const action = typeof body?.['action'] === 'string' ? body['action'] : 'send';
  if (action === 'setNumber' || action === 'removeNumber') return changeNumber(action, body ?? {});

  const scope = await readScope(body?.['brand'] ?? UNASSIGNED);
  if (scope instanceof Response) return scope;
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
    console.error(`whatsapp: send failed: ${describeError(error)}`);
    return json(502, { error: 'WhatsApp did not accept the message. Try again, and check the access token if it keeps failing.' });
  }

  // The message is out. Keeping it waits its turn behind other saves, is retried against a conflicting save, and a failure to keep it does not undo the send.
  try {
    await inTurn(WHATSAPP_TURN, async () => {
      for (let attempt = 1; ; attempt++) {
        const current = await loadWhatsApp();
        try {
          await saveWhatsApp(
            addSent(current.file, { id, direction: 'out', contact: to, type: 'text', text, at: new Date(now).toISOString(), phoneNumberId: config.phoneNumberId, status: 'sent' }),
            current.etag,
          );
          return;
        } catch (error) {
          if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
          throw error;
        }
      }
    });
  } catch (error) {
    console.error(`whatsapp: sent ${id} but could not keep it: ${describeError(error)}`);
  }
  return json(200, { ok: true, id });
}
