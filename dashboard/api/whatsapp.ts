/**
 * GET  /api/whatsapp?brand=x[&check=1]  One client's WhatsApp data: conversations, messages, campaign-code counts, its number, and the list of clients.
 *                                       `brand` is a client's name or "unassigned". With check=1 the publisher also asks Meta about the number.
 * POST /api/whatsapp   {"brand", "to": "919800000001", "text": "..."}  A free-form reply to a customer who wrote in the last 24 hours.
 *                      {"brand", "action": "resolve" | "reopen" | "assign" | "saveReply" | "deleteReply", ...}  The team's own bookkeeping.
 *                      {"action": "setNumber", "brand", "phoneNumberId", "wabaId"?, "token"?}  /  {"action": "removeNumber", "brand"}
 *
 * Signed-in people only, from this site's own pages only (writes). The publisher does the work; this function reaches it with a secret the
 * browser never sees. A reply is a message to a customer, so it follows the publishing switch like every other thing that goes out.
 */
import { describeError, json } from '../lib/http.js';
import { PUBLISHING_OFF_MESSAGE, publishingEnabled } from '../lib/publishing.js';
import { isSameOrigin, isSignedIn } from '../lib/security.js';
import { parseWhatsApp } from '../shared/whatsapp.js';

const TIMEOUT_MS = 40_000;
const MAX_BODY_BYTES = 16 * 1024;
const NUMBER = /^[1-9]\d{6,14}$/;
const MAX_TEXT = 4096;
const BRAND = /^(unassigned|[a-z0-9][a-z0-9-]{0,40})$/;
const CLIENT = /^[a-z0-9][a-z0-9-]{0,40}$/;
/** A real client, not the view of conversations on numbers nobody owns. */
const isClient = (value: unknown): value is string => typeof value === 'string' && CLIENT.test(value) && value !== 'unassigned';
const DIGITS = /^\d{5,25}$/;
const MAX_TOKEN = 1024;

function publisher(path: string): { url: URL; secret: string } | null {
  const target = process.env['EDIT_URL'];
  const secret = process.env['EDIT_SECRET'];
  return target && secret ? { url: new URL(path, target), secret } : null;
}

export async function GET(request: Request): Promise<Response> {
  if (!isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) return json(401, { error: 'Not signed in' });
  const upstream = publisher('/api/whatsapp');
  if (!upstream) return json(503, { error: 'Editing is not configured' });
  const params = new URL(request.url).searchParams;
  const brand = params.get('brand') ?? 'unassigned';
  if (!BRAND.test(brand)) return json(400, { error: 'Pick a client first.' });
  upstream.url.searchParams.set('brand', brand);
  if (params.get('check') === '1') upstream.url.searchParams.set('check', '1');
  try {
    const response = await fetch(upstream.url, { headers: { Authorization: `Bearer ${upstream.secret}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return json(502, { error: `The publisher answered ${response.status}` });
    // Read and written out again: only what the screen understands passes through.
    return json(200, { ...parseWhatsApp(await response.json().catch(() => null)) });
  } catch (error) {
    return json(502, { error: describeError(error) });
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const CONTACT = /^[A-Za-z0-9._:-]{1,64}$/;
const ID = /^[A-Za-z0-9-]{1,64}$/;
const MAX_NAME = 40;
const MAX_REPLY = 1024;

const short = (value: unknown, max: number): string | null => (typeof value === 'string' && value.trim() !== '' && value.trim().length <= max ? value.trim() : null);

/** The team's own bookkeeping (resolve, reopen, assign, saved replies): checked here, and only the parts that belong to the action are passed on. */
function teamPayload(action: string, raw: Record<string, unknown>): Record<string, unknown> | string {
  const by = short(raw['by'], MAX_NAME);
  const contact = typeof raw['contact'] === 'string' && CONTACT.test(raw['contact']) ? raw['contact'] : null;
  switch (action) {
    case 'resolve':
    case 'reopen':
      return by && contact ? { action, contact, by } : 'Say who you are, and pick a conversation.';
    case 'assign': {
      const assignee = raw['assignee'] === null || raw['assignee'] === undefined || raw['assignee'] === '' ? null : short(raw['assignee'], MAX_NAME);
      if (raw['assignee'] !== null && raw['assignee'] !== undefined && raw['assignee'] !== '' && assignee === null) return `A name can be at most ${MAX_NAME} characters.`;
      return by && contact ? { action, contact, assignee, by } : 'Say who you are, and pick a conversation.';
    }
    case 'saveReply': {
      const title = short(raw['title'], MAX_NAME);
      const text = short(raw['text'], MAX_REPLY);
      return title && text ? { action, title, text } : `A saved reply needs a title (at most ${MAX_NAME} characters) and words (at most ${MAX_REPLY}).`;
    }
    case 'deleteReply':
      return typeof raw['id'] === 'string' && ID.test(raw['id']) ? { action, id: raw['id'] } : 'That saved reply is not valid.';
    case 'setNumber': {
      const client = isClient(raw['brand']) ? raw['brand'] : null;
      const phoneNumberId = typeof raw['phoneNumberId'] === 'string' ? raw['phoneNumberId'].trim() : '';
      const wabaId = typeof raw['wabaId'] === 'string' ? raw['wabaId'].trim() : '';
      const token = typeof raw['token'] === 'string' ? raw['token'].trim() : '';
      if (!client) return 'Pick a client first.';
      if (!DIGITS.test(phoneNumberId)) return 'The phone number id is digits only, as shown in the Meta app under WhatsApp, API setup.';
      if (wabaId !== '' && !DIGITS.test(wabaId)) return 'The business account id is digits only.';
      if (token.length > MAX_TOKEN || /\s/.test(token)) return 'That access token does not look right: it is one long string with no spaces.';
      return { action, brand: client, phoneNumberId, ...(wabaId ? { wabaId } : {}), ...(token ? { token } : {}) };
    }
    case 'removeNumber':
      return isClient(raw['brand']) ? { action, brand: raw['brand'] } : 'Pick a client first.';
    default:
      return 'That action is not known.';
  }
}

export async function POST(request: Request): Promise<Response> {
  if (!isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) return json(401, { error: 'Not signed in' });
  if (!isSameOrigin(request)) return json(403, { error: 'Request not allowed' });
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return json(413, { error: 'That is too large' });
  const raw = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const action = typeof raw?.['action'] === 'string' ? raw['action'] : 'send';
  const brand = raw?.['brand'] ?? 'unassigned';
  if (typeof brand !== 'string' || !BRAND.test(brand)) return json(400, { error: 'Pick a client first.' });
  const team = action === 'send' ? null : teamPayload(action, raw ?? {});
  if (typeof team === 'string') return json(400, { error: team });
  let forward: Record<string, unknown>;
  if (team !== null) {
    // Bookkeeping inside the dashboard: nothing is sent to a customer, so the publishing switch does not apply. Giving a client a number is bookkeeping too.
    forward = { brand, ...team };
  } else {
    const to = typeof raw?.['to'] === 'string' ? raw['to'].trim() : '';
    const message = typeof raw?.['text'] === 'string' ? raw['text'].trim() : '';
    if (!NUMBER.test(to)) return json(400, { error: 'The number must be digits only with the country code, such as 919800000001.' });
    if (!message) return json(400, { error: 'Write a message first.' });
    if (message.length > MAX_TEXT) return json(400, { error: `The message is too long (the limit is ${MAX_TEXT} characters).` });
    if (!publishingEnabled()) return json(503, { error: PUBLISHING_OFF_MESSAGE });
    forward = { brand, to, text: message };
  }

  const upstream = publisher('/api/whatsapp');
  if (!upstream) return json(503, { error: 'Editing is not configured' });
  try {
    const response = await fetch(upstream.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${upstream.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(forward),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.ok) return json(200, team !== null && isRecord(answer?.['reply']) ? { ok: true, reply: answer['reply'] } : { ok: true });
    const reason = answer?.['error'];
    const known = response.status >= 400 && response.status < 500 && typeof reason === 'string';
    return json(known ? response.status : 502, { error: known ? reason : `The publisher answered ${response.status}` });
  } catch (error) {
    return json(502, { error: describeError(error) });
  }
}
