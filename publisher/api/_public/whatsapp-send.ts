/**
 * POST /api/public/v1/messages/send: a business's own system sends one approved template with an API key made in its Developers area.
 *
 *   Authorization: Bearer bbwa_...
 *   {"template_name", "language"?, "contact_phone", "body_data"?, "header_data"?, "button_data"?}
 *
 * This is a public address. The key decides the business (nothing in the body does), and the message goes through the same `sendTemplate` path as
 * the chat screen, so STOP, consent, approval and the daily limit hold exactly as there.
 */
import { loadClients, loadPauses, loadWhatsAppCrm, storeConfigured } from '../../lib/store.js';
import { findWorkspace } from '../../lib/clients.js';
import { describeError, json } from '../../lib/http.js';
import { inTurn } from '../../lib/in-turn.js';
import { billingEnded } from '../../lib/pauses.js';
import { API_KEY_PATTERN, apiKeyAllowed, PUBLIC_SEND_MAX_BYTES, type ApiKey } from '../../lib/whatsapp-api-keys.js';
import { maskPhone } from '../../lib/whatsapp-api-log.js';
import { authenticateApiKey, logRequest, touchApiKey } from '../../lib/whatsapp-developers.js';
import { slotsOf, type TemplateSlot } from '../../lib/whatsapp-template-shape.js';
import { isSendableNumber } from '../../lib/whatsapp.js';
import { POST as chatPost } from '../whatsapp.js';

const ENDPOINT = '/api/public/v1/messages/send';
const MAX_VALUE = 1024;
const FIELDS = new Set(['template_name', 'language', 'contact_phone', 'body_data', 'header_data', 'button_data']);

const WINDOW_MS = 60_000;
const CALLS_PER_BUSINESS = 60;
const FAILURES_PER_ADDRESS = 20;
const MAX_TRACKED = 10_000;
/** In memory: the publisher is one process. A restart only forgets the last minute. */
const calls = new Map<string, number[]>();
const failures = new Map<string, number[]>();

export function resetPublicLimits(): void {
  calls.clear();
  failures.clear();
}

const recent = (map: Map<string, number[]>, key: string, now: number): number[] => (map.get(key) ?? []).filter((t) => now - t < WINDOW_MS);

function note(map: Map<string, number[]>, key: string, now: number): void {
  if (map.size >= MAX_TRACKED && !map.has(key)) map.clear();
  map.set(key, [...recent(map, key, now), now]);
}

interface Outcome {
  status: number;
  body: Record<string, unknown>;
  code?: string;
  template?: string;
  to?: string;
}

const refuse = (status: number, code: string, error: string): Outcome => ({ status, code, body: { status: 'error', code, error } });
const answer = (outcome: Outcome): Response => json(outcome.status, outcome.body);
const unauthorized = (): Response => answer(refuse(401, 'UNAUTHORIZED', 'unauthorized'));
const tooMany = (): Outcome => refuse(429, 'RATE_LIMITED', 'Too many requests. Wait a minute and try again.');

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const isValue = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_VALUE && !/\p{Cc}/u.test(value);

/** The values of one text part, matched to the template's variables exactly: none missing and none extra. */
function namedValues(given: unknown, slots: readonly TemplateSlot[], field: string): Map<string, string> | string {
  const data = given ?? {};
  const names = slots.map((s) => s.name as string);
  if (!isRecord(data) || Object.keys(data).length !== names.length || !names.every((n) => Object.hasOwn(data, n) && isValue(data[n]))) {
    return names.length ? `${field} must give a value (up to ${MAX_VALUE} characters, one line) for exactly: ${names.join(', ')}.` : `This template takes no ${field}.`;
  }
  return new Map(names.map((n) => [n, data[n] as string]));
}

/** The send's values in the order the template wants them, or what is wrong. */
function paramsFor(slots: readonly TemplateSlot[], body: Record<string, unknown>): string[] | string {
  const header = namedValues(body['header_data'], slots.filter((s) => s.part === 'header'), 'header_data');
  if (typeof header === 'string') return header;
  const text = namedValues(body['body_data'], slots.filter((s) => s.part === 'body'), 'body_data');
  if (typeof text === 'string') return text;
  const wanted = slots.filter((s) => s.part === 'url' || s.part === 'copy').length;
  const buttons = body['button_data'] ?? [];
  if (!Array.isArray(buttons) || buttons.length !== wanted || !buttons.every(isValue)) return `button_data must be a list of ${wanted} value(s) for this template.`;
  let next = 0;
  return slots.map((s) => (s.part === 'header' ? header.get(s.name as string) : s.part === 'body' ? text.get(s.name as string) : (buttons[next++] as string)) as string);
}

async function readBody(request: Request): Promise<Record<string, unknown> | Outcome> {
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return refuse(415, 'INVALID_REQUEST', 'Send JSON with Content-Type: application/json.');
  const tooLarge = refuse(413, 'REQUEST_TOO_LARGE', 'The request is too large.');
  if (Number(request.headers.get('content-length') ?? 0) > PUBLIC_SEND_MAX_BYTES) return tooLarge;
  const raw = await request.text();
  if (Buffer.byteLength(raw) > PUBLIC_SEND_MAX_BYTES) return tooLarge;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && Object.keys(parsed).every((k) => FIELDS.has(k))) return parsed;
  } catch {
    // Said below.
  }
  return refuse(400, 'INVALID_REQUEST', `Send a JSON object with only: ${[...FIELDS].join(', ')}.`);
}

const isOutcome = (value: Record<string, unknown> | Outcome): value is Outcome => typeof (value as Outcome).status === 'number' && isRecord((value as Outcome).body);

/** The code for a refusal of the shared send path; its sentences are ours and safe to pass on. */
const codeFor = (status: number): string => (status === 429 ? 'DAILY_LIMIT' : status === 409 ? 'NOT_ALLOWED' : status === 503 ? 'NOT_CONNECTED' : status === 400 ? 'INVALID_REQUEST' : status === 404 ? 'TEMPLATE_NOT_FOUND' : 'SEND_FAILED');

async function sendFor(brand: string, request: Request, now: number): Promise<Outcome> {
  const body = await readBody(request);
  if (isOutcome(body)) return body;
  const name = body['template_name'];
  const language = body['language'];
  if (typeof name !== 'string' || !name || name.length > 512 || (language !== undefined && (typeof language !== 'string' || language.length > 15))) return refuse(400, 'INVALID_REQUEST', 'template_name is needed; language is its code, such as en.');
  const phone = typeof body['contact_phone'] === 'string' ? body['contact_phone'].replace(/^\+/, '') : '';
  if (!isSendableNumber(phone)) return refuse(400, 'INVALID_REQUEST', 'contact_phone is one number with its country code, digits only.');

  const { file } = await loadWhatsAppCrm(brand);
  const named = file.templates.filter((t) => t.name === name && (language === undefined || t.language === language));
  const template = named[0];
  if (!template) return refuse(404, 'TEMPLATE_NOT_FOUND', 'No template has that name and language.');
  if (named.length > 1) return refuse(400, 'INVALID_REQUEST', 'This template exists in several languages. Say which with "language".');
  const params = paramsFor(slotsOf(template), body);
  if (typeof params === 'string') return refuse(400, 'INVALID_REQUEST', params);

  // One at a time for each business, so calls made together cannot all pass the daily limit before any of them is counted.
  const response = await inTurn(`whatsapp:api-send:${brand}`, () =>
    chatPost(
      new Request('http://internal/api/whatsapp', {
        method: 'POST',
        headers: { authorization: `Bearer ${process.env['EDIT_SECRET'] ?? ''}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'sendTemplate', brand, to: phone, templateId: template.id, params }),
      }),
    ),
  );
  const done = (await response.json().catch(() => ({}))) as { id?: unknown; error?: unknown };
  const about = { template: template.name, to: maskPhone(phone) };
  if (!response.ok) return { ...refuse(response.status, codeFor(response.status), typeof done.error === 'string' ? done.error : 'The message could not be sent.'), ...about };
  return { status: 200, body: { status: 'success', message_id: done.id, template_name: template.name, timestamp: new Date(now).toISOString() }, ...about };
}

/** The key's business as it is today, or null when the customer or her workspace is gone. */
async function workspaceOf(key: ApiKey): Promise<{ brand: string; stopped: boolean } | null> {
  const [{ file: clients }, { file: pauses }] = await Promise.all([loadClients(), loadPauses()]);
  const found = findWorkspace(clients, key.product, key.externalId);
  return found && found.brand === key.brand ? { brand: found.brand, stopped: found.archived === true || billingEnded(pauses, found.brand) } : null;
}

export async function POST(request: Request): Promise<Response> {
  const started = Date.now();
  try {
    if (!storeConfigured() || !process.env['EDIT_SECRET']) return answer(refuse(503, 'UNAVAILABLE', 'The service is not available.'));
    // Set by nginx; the publisher itself listens on this machine only.
    const address = request.headers.get('x-real-ip') ?? 'direct';
    if (recent(failures, address, started).length >= FAILURES_PER_ADDRESS) return answer(tooMany());
    const presented = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
    const key = API_KEY_PATTERN.test(presented) ? await authenticateApiKey(presented) : null;
    const workspace = key && apiKeyAllowed(key) ? await workspaceOf(key) : null;
    if (!key || !workspace) {
      note(failures, address, started);
      return unauthorized();
    }

    // A refusal for going too fast is not logged, so a flood cannot push the real calls out of the log or cost a write each.
    if (recent(calls, workspace.brand, started).length >= CALLS_PER_BUSINESS) return answer(tooMany());
    note(calls, workspace.brand, started);

    let outcome: Outcome;
    try {
      if (workspace.stopped) outcome = refuse(409, 'NOT_ALLOWED', 'Sending is stopped for this account.');
      else if (process.env['SOCIAL_PUBLISHING_ENABLED'] !== 'true') outcome = refuse(503, 'SENDING_OFF', 'Sending is switched off for now.');
      else outcome = await sendFor(workspace.brand, request, started);
    } catch (error) {
      console.error(`whatsapp api: ${workspace.brand}: ${describeError(error)}`);
      outcome = refuse(500, 'INTERNAL', 'The message could not be sent.');
    }
    await logRequest(workspace.brand, {
      at: new Date(started).toISOString(),
      keyId: key.id,
      keyName: key.name,
      method: 'POST',
      endpoint: ENDPOINT,
      status: outcome.status,
      durationMs: Date.now() - started,
      ...(outcome.code ? { code: outcome.code } : {}),
      ...(outcome.template ? { template: outcome.template } : {}),
      ...(outcome.to ? { to: outcome.to } : {}),
    });
    await touchApiKey(key.id, started);
    return answer(outcome);
  } catch (error) {
    console.error(`whatsapp api: ${describeError(error)}`);
    return answer(refuse(500, 'INTERNAL', 'The message could not be sent.'));
  }
}
