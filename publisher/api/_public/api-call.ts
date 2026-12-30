/**
 * What every call of a customer's own system shares (`Authorization: Bearer bbwa_...`): the key, the limits, the template and its values, the answer
 * and the log. These are public addresses: the key decides the business, and nothing in the body does.
 */
import { loadClients, loadPauses, loadWhatsAppCrm, storeConfigured } from '../../lib/store.js';
import { findWorkspace } from '../../lib/clients.js';
import { describeError, json } from '../../lib/http.js';
import { billingEnded } from '../../lib/pauses.js';
import { API_KEY_PATTERN, apiKeyAllowed, PUBLIC_SEND_MAX_BYTES, type ApiKey } from '../../lib/whatsapp-api-keys.js';
import type { Template } from '../../lib/whatsapp-crm.js';
import { authenticateApiKey, logRequest, touchApiKey } from '../../lib/whatsapp-developers.js';
import { slotsOf, type TemplateSlot } from '../../lib/whatsapp-template-shape.js';

const MAX_VALUE = 1024;

const WINDOW_MS = 60_000;
const CALLS_PER_BUSINESS = 60;
const FAILURES_PER_ADDRESS = 20;
const MAX_TRACKED = 10_000;
/** In memory: the publisher is one process. A restart only forgets the last minute. */
const calls = new Map<string, number[]>();
const failures = new Map<string, number[]>();
/** The login codes sent to each number. */
const codes = new Map<string, number[]>();

export function resetPublicLimits(): void {
  calls.clear();
  failures.clear();
  codes.clear();
}

const recent = (map: Map<string, number[]>, key: string, now: number, windowMs: number = WINDOW_MS): number[] => (map.get(key) ?? []).filter((t) => now - t < windowMs);

function note(map: Map<string, number[]>, key: string, now: number, windowMs: number = WINDOW_MS): void {
  if (map.size >= MAX_TRACKED && !map.has(key)) map.clear();
  map.set(key, [...recent(map, key, now, windowMs), now]);
}

const CODES_WINDOW_MS = 10 * 60_000;
const CODES_PER_NUMBER = 5;

/** Counts a login code to this number; false when it already had as many as anyone needs, so a login form cannot be used to flood a person. */
export function takeCode(brand: string, phone: string, now: number): boolean {
  const key = `${brand}:${phone}`;
  if (recent(codes, key, now, CODES_WINDOW_MS).length >= CODES_PER_NUMBER) return false;
  note(codes, key, now, CODES_WINDOW_MS);
  return true;
}

export interface Outcome {
  status: number;
  body: Record<string, unknown>;
  code?: string;
  template?: string;
  to?: string;
}

export const refuse = (status: number, code: string, error: string): Outcome => ({ status, code, body: { status: 'error', code, error } });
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

/** The JSON object of a call, with only the fields it may carry, or what is wrong. */
export async function readBody(request: Request, fields: readonly string[]): Promise<Record<string, unknown> | Outcome> {
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return refuse(415, 'INVALID_REQUEST', 'Send JSON with Content-Type: application/json.');
  const tooLarge = refuse(413, 'REQUEST_TOO_LARGE', 'The request is too large.');
  if (Number(request.headers.get('content-length') ?? 0) > PUBLIC_SEND_MAX_BYTES) return tooLarge;
  const raw = await request.text();
  if (Buffer.byteLength(raw) > PUBLIC_SEND_MAX_BYTES) return tooLarge;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && Object.keys(parsed).every((k) => fields.includes(k))) return parsed;
  } catch {
    // Said below.
  }
  return refuse(400, 'INVALID_REQUEST', `Send a JSON object with only: ${fields.join(', ')}.`);
}

export const isOutcome = (value: Record<string, unknown> | Outcome): value is Outcome => typeof (value as Outcome).status === 'number' && isRecord((value as Outcome).body);

/** The template named in a call and its values in order, or what is wrong. */
export async function templateFor(brand: string, body: Record<string, unknown>): Promise<{ template: Template; params: string[] } | Outcome> {
  const name = body['template_name'];
  const language = body['language'];
  if (typeof name !== 'string' || !name || name.length > 512 || (language !== undefined && (typeof language !== 'string' || language.length > 15))) return refuse(400, 'INVALID_REQUEST', 'template_name is needed; language is its code, such as en.');
  const { file } = await loadWhatsAppCrm(brand);
  const named = file.templates.filter((t) => t.name === name && (language === undefined || t.language === language));
  const template = named[0];
  if (!template) return refuse(404, 'TEMPLATE_NOT_FOUND', 'No template has that name and language.');
  if (named.length > 1) return refuse(400, 'INVALID_REQUEST', 'This template exists in several languages. Say which with "language".');
  const params = paramsFor(slotsOf(template), body);
  return typeof params === 'string' ? refuse(400, 'INVALID_REQUEST', params) : { template, params };
}

/** The code for a refusal of the shared send path; its sentences are ours and safe to pass on. */
export const codeFor = (status: number): string => (status === 429 ? 'DAILY_LIMIT' : status === 409 ? 'NOT_ALLOWED' : status === 503 ? 'NOT_CONNECTED' : status === 400 ? 'INVALID_REQUEST' : status === 404 ? 'TEMPLATE_NOT_FOUND' : 'SEND_FAILED');

/** The key's business as it is today, or null when the customer or her workspace is gone. */
async function workspaceOf(key: ApiKey): Promise<{ brand: string; stopped: boolean } | null> {
  const [{ file: clients }, { file: pauses }] = await Promise.all([loadClients(), loadPauses()]);
  const found = findWorkspace(clients, key.product, key.externalId);
  return found && found.brand === key.brand ? { brand: found.brand, stopped: found.archived === true || billingEnded(pauses, found.brand) } : null;
}

/** Runs one call of a customer's own system: her key decides the business, and the call is limited, answered and logged the same way whatever it does. */
export async function apiCall(request: Request, endpoint: string, work: (brand: string, now: number) => Promise<Outcome>): Promise<Response> {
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
      else outcome = await work(workspace.brand, started);
    } catch (error) {
      console.error(`whatsapp api: ${workspace.brand}: ${describeError(error)}`);
      outcome = refuse(500, 'INTERNAL', 'The message could not be sent.');
    }
    await logRequest(workspace.brand, {
      at: new Date(started).toISOString(),
      keyId: key.id,
      keyName: key.name,
      method: 'POST',
      endpoint,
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
