/**
 * Connecting a customer's own WhatsApp number from the product, with Meta's Embedded Signup. The customer logs in to Facebook in a popup on the product's page and picks or
 * creates a WhatsApp business account and a number; the popup hands the page a one-time code, the account id and the number id. The product sends them here and this swaps the
 * code for an access token, attaches our app to the account (so Meta sends its messages to our webhook) and, for a number that still has to be registered, registers it.
 *
 * Nothing here keeps anything: it returns the token and the ids, and the caller saves them (encrypted) against the customer.
 */
import { randomInt } from 'node:crypto';
import { whatsappGraph, WhatsAppApiError } from './whatsapp.js';

const DIGITS = /^\d{5,25}$/;
const CODE = /^[A-Za-z0-9_.~-]{10,2048}$/;
const PIN = /^\d{6}$/;

export interface SignupInput {
  code: unknown;
  phoneNumberId: unknown;
  wabaId: unknown;
  /** Six digits the caller chose for the number. Left out, a number that still has to be registered gets a PIN made here (see `SignupResult.pin`). */
  pin?: unknown;
}

export interface SignupResult {
  token: string;
  phoneNumberId: string;
  wabaId: string;
  /** The PIN the number was registered with, when this call registered it: the caller must keep it (encrypted), Meta asks for it to move or re-register the number. */
  pin?: string;
  /** Meta says the number is also in use on the WhatsApp Business app (coexistence). Only known when no PIN was given. */
  onBizApp?: true;
}

/** Six random digits, leading zeros kept. */
export const newPin = (): string => String(randomInt(0, 1_000_000)).padStart(6, '0');

export class SignupError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'SignupError';
    this.status = status;
  }
}

/** What the popup needs on the product's page. These are public values (the app id is shown to anyone who opens the popup); the app secret is never in it. */
export function signupSettings(env: NodeJS.ProcessEnv = process.env): { appId: string; configId: string; graphVersion: string } | null {
  const appId = env['FACEBOOK_APP_ID']?.trim() ?? '';
  const configId = env['WHATSAPP_SIGNUP_CONFIG_ID']?.trim() ?? '';
  if (!DIGITS.test(appId) || !DIGITS.test(configId)) return null;
  const version = /\/(v\d+\.\d+)$/.exec(whatsappGraph())?.[1] ?? 'v21.0';
  return { appId, configId, graphVersion: version };
}

async function graph(step: string, path: string, init: RequestInit, token?: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${whatsappGraph()}${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string> | undefined), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) throw new WhatsAppApiError(step, JSON.stringify(body.error ?? body));
  return body;
}

/** Validates what the popup gave, swaps the code for a token, attaches our app to the account and registers the number when a PIN was given. */
export async function completeSignup(input: SignupInput, env: NodeJS.ProcessEnv = process.env): Promise<SignupResult> {
  const code = typeof input.code === 'string' ? input.code.trim() : '';
  const phoneNumberId = typeof input.phoneNumberId === 'string' ? input.phoneNumberId.trim() : '';
  const wabaId = typeof input.wabaId === 'string' ? input.wabaId.trim() : '';
  if (!CODE.test(code)) throw new SignupError('code is the one-time code the Meta popup gave the page');
  if (!DIGITS.test(phoneNumberId)) throw new SignupError('phoneNumberId is the number id from the popup (digits only)');
  if (!DIGITS.test(wabaId)) throw new SignupError('wabaId is the business account id from the popup (digits only)');
  const pin = input.pin === undefined || input.pin === null || input.pin === '' ? null : typeof input.pin === 'string' && PIN.test(input.pin) ? input.pin : undefined;
  if (pin === undefined) throw new SignupError('pin is the six digits the customer chose for the number');
  const appId = env['FACEBOOK_APP_ID']?.trim();
  const appSecret = (env['WHATSAPP_APP_SECRET'] ?? env['FACEBOOK_APP_SECRET'])?.trim();
  if (!appId || !appSecret) throw new SignupError('Connecting a number is not set up on this server yet.', 503);

  // The app secret travels in the address of this one call, as Meta's own documentation shows for exchanging a code; it is never logged here.
  const query = new URLSearchParams({ client_id: appId, client_secret: appSecret, code });
  const exchanged = await graph('exchange code', `/oauth/access_token?${query.toString()}`, { method: 'GET' });
  const token = typeof exchanged['access_token'] === 'string' ? exchanged['access_token'] : '';
  if (!token) throw new SignupError('Meta did not give an access token for that code. Start the connection again.', 502);

  await graph('subscribe app', `/${wabaId}/subscribed_apps`, { method: 'POST' }, token);
  // A PIN given by the caller is used as before. With none, the number is registered only when Meta says it is not connected yet (a connected number needs no
  // registration, and registering it again with a PIN of ours could be refused), and the PIN made here is handed back to be kept.
  let used = pin;
  let onBizApp = false;
  if (used === null) {
    const state = await graph('read number', `/${phoneNumberId}?fields=status,is_on_biz_app`, { method: 'GET' }, token);
    onBizApp = state['is_on_biz_app'] === true;
    if (state['status'] !== 'CONNECTED' && !onBizApp) used = newPin();
  }
  if (used !== null) await graph('register number', `/${phoneNumberId}/register`, { method: 'POST', body: JSON.stringify({ messaging_product: 'whatsapp', pin: used }) }, token);
  return { token, phoneNumberId, wabaId, ...(used !== null ? { pin: used } : {}), ...(onBizApp ? { onBizApp: true as const } : {}) };
}

/**
 * A number connected through the WhatsApp Business app: asks Meta to send the chat history the owner agreed to share on the phone. Meta allows this once, within 24 hours
 * of connecting, and answers with `history` webhooks (or an error when the owner declined). Best effort: a refusal here never undoes the connection.
 */
export async function requestHistorySync(token: string, phoneNumberId: string): Promise<boolean> {
  try {
    await graph('request chat history', `/${phoneNumberId}/smb_app_data`, { method: 'POST', body: JSON.stringify({ messaging_product: 'whatsapp', sync_type: 'history' }) }, token);
    return true;
  } catch (error) {
    console.error(`whatsapp: chat history was not requested for ${phoneNumberId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
