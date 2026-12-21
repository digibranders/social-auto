/**
 * The WhatsApp number each client sends from: one number per client and one client per number. Which of our numbers a message arrived on
 * is recorded with the message, so the client it belongs to is worked out from this list when the messages are read. Moving a number to
 * another client therefore moves its whole history with it, and nothing stored has to be rewritten.
 *
 * A number's access token is kept encrypted, like the tokens of the other channels. A number with no token of its own sends with the
 * server's token (WHATSAPP_ACCESS_TOKEN) when it is the server's own number (WHATSAPP_PHONE_NUMBER_ID), which is how the free test number
 * is given to a client without anyone typing its token anywhere.
 */
import { decrypt, encrypt, parseKey } from './crypto.js';
import type { WhatsAppConfig, WhatsAppFile } from './whatsapp.js';

export const BRAND = /^[a-z0-9][a-z0-9-]{0,40}$/;
const PHONE_NUMBER_ID = /^\d{5,25}$/;
const WABA_ID = /^\d{5,25}$/;
const MAX_TOKEN_LENGTH = 1024;

export interface NumberEntry {
  brand: string;
  phoneNumberId: string;
  wabaId?: string;
  /** The access token, encrypted. Absent when the number uses the server's own token. */
  token?: string;
  /** The six-digit PIN the number was registered with, encrypted. Never shown on a screen or in a list. */
  pin?: string;
}

export interface NumbersFile {
  numbers: NumberEntry[];
}

export const EMPTY_NUMBERS: NumbersFile = { numbers: [] };

export class NumbersError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'NumbersError';
    this.status = status;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

export function parseNumbersFile(raw: unknown): NumbersFile {
  if (!isRecord(raw) || !Array.isArray(raw['numbers'])) throw new Error('whatsapp-numbers.json: "numbers" must be an array');
  const seenBrands = new Set<string>();
  const seenNumbers = new Set<string>();
  const numbers = raw['numbers'].map((entry, index): NumberEntry => {
    const where = `whatsapp-numbers.json: numbers[${index}]`;
    if (!isRecord(entry)) throw new Error(`${where} must be an object`);
    const brand = text(entry['brand']);
    const phoneNumberId = text(entry['phoneNumberId']);
    if (!brand || !BRAND.test(brand)) throw new Error(`${where}: brand is not valid`);
    if (!phoneNumberId || !PHONE_NUMBER_ID.test(phoneNumberId)) throw new Error(`${where}: phoneNumberId is not valid`);
    if (seenBrands.has(brand)) throw new Error(`${where}: client "${brand}" has more than one number`);
    if (seenNumbers.has(phoneNumberId)) throw new Error(`${where}: number ${phoneNumberId} belongs to more than one client`);
    seenBrands.add(brand);
    seenNumbers.add(phoneNumberId);
    const wabaId = text(entry['wabaId']);
    if (wabaId && !WABA_ID.test(wabaId)) throw new Error(`${where}: wabaId is not valid`);
    const token = text(entry['token']);
    const pin = text(entry['pin']);
    return { brand, phoneNumberId, ...(wabaId ? { wabaId } : {}), ...(token ? { token } : {}), ...(pin ? { pin } : {}) };
  });
  return { numbers };
}

export const numberOfBrand = (file: NumbersFile, brand: string): NumberEntry | undefined => file.numbers.find((n) => n.brand === brand);
export const brandOfNumber = (file: NumbersFile, phoneNumberId: string): string | null => file.numbers.find((n) => n.phoneNumberId === phoneNumberId)?.brand ?? null;

export interface NumberInput {
  brand: unknown;
  phoneNumberId: unknown;
  wabaId?: unknown;
  token?: unknown;
  /** Six digits; kept encrypted. Left out, the PIN already saved for the same number stays. */
  pin?: unknown;
}

/**
 * Gives a client its number, replacing the one it had. Leaving the token out keeps the one already saved for the same number; a number
 * saved with no token at all sends with the server's own token, if it is the server's own number.
 */
export function setNumber(file: NumbersFile, input: NumberInput, key: Buffer): NumbersFile {
  const brand = text(input.brand);
  if (!brand || !BRAND.test(brand)) throw new NumbersError('Pick a client first.');
  const phoneNumberId = text(input.phoneNumberId);
  if (!phoneNumberId || !PHONE_NUMBER_ID.test(phoneNumberId)) throw new NumbersError('The phone number id is digits only, as shown in the Meta app under WhatsApp, API setup.');
  const wabaId = input.wabaId === undefined || input.wabaId === null || input.wabaId === '' ? null : text(input.wabaId);
  if (input.wabaId !== undefined && input.wabaId !== null && input.wabaId !== '' && (wabaId === null || !WABA_ID.test(wabaId))) throw new NumbersError('The business account id is digits only.');
  const rawToken = input.token === undefined || input.token === null || input.token === '' ? null : text(input.token);
  if (input.token !== undefined && input.token !== null && input.token !== '' && (rawToken === null || /\s/.test(rawToken) || rawToken.length > MAX_TOKEN_LENGTH)) {
    throw new NumbersError('That access token does not look right: it is one long string with no spaces.');
  }
  const rawPin = input.pin === undefined || input.pin === null || input.pin === '' ? null : text(input.pin);
  if (input.pin !== undefined && input.pin !== null && input.pin !== '' && (rawPin === null || !/^\d{6}$/.test(rawPin))) throw new NumbersError('The PIN is six digits.');
  const holder = brandOfNumber(file, phoneNumberId);
  if (holder !== null && holder !== brand) throw new NumbersError(`That number already belongs to the client "${holder}". Remove it there first.`, 409);

  const previous = numberOfBrand(file, brand);
  const keepToken = rawToken === null && previous?.phoneNumberId === phoneNumberId ? previous.token : undefined;
  const keepPin = rawPin === null && previous?.phoneNumberId === phoneNumberId ? previous.pin : undefined;
  const entry: NumberEntry = {
    brand,
    phoneNumberId,
    ...(wabaId ? { wabaId } : previous?.phoneNumberId === phoneNumberId && previous.wabaId && input.wabaId === undefined ? { wabaId: previous.wabaId } : {}),
    ...(rawToken ? { token: encrypt(rawToken, key) } : keepToken ? { token: keepToken } : {}),
    ...(rawPin ? { pin: encrypt(rawPin, key) } : keepPin ? { pin: keepPin } : {}),
  };
  return { numbers: [...file.numbers.filter((n) => n.brand !== brand), entry] };
}

export function removeNumber(file: NumbersFile, brand: unknown): NumbersFile {
  if (typeof brand !== 'string' || !numberOfBrand(file, brand)) throw new NumbersError('That client has no WhatsApp number.', 404);
  return { numbers: file.numbers.filter((n) => n.brand !== brand) };
}

/** What a number sends with: its own saved token, else the server's token when it is the server's own number; null when it has neither. */
export function configFor(entry: NumberEntry, key: Buffer, env: NodeJS.ProcessEnv = process.env): WhatsAppConfig | null {
  const wabaId = entry.wabaId ?? (env['WHATSAPP_WABA_ID']?.trim() || undefined);
  if (entry.token) return { phoneNumberId: entry.phoneNumberId, token: decrypt(entry.token, key), ...(wabaId ? { wabaId } : {}) };
  const serverToken = env['WHATSAPP_ACCESS_TOKEN']?.trim();
  if (serverToken && env['WHATSAPP_PHONE_NUMBER_ID']?.trim() === entry.phoneNumberId) return { phoneNumberId: entry.phoneNumberId, token: serverToken, ...(wabaId ? { wabaId } : {}) };
  return null;
}

export type NumberSource = 'saved' | 'server' | 'none';

export interface PublicNumber {
  brand: string;
  phoneNumberId: string;
  wabaId: string | null;
  /** Where its token comes from: saved with the number, the server's own, or nowhere (it cannot send). Never the token itself. */
  source: NumberSource;
}

/** The list the screen shows: no token, only whether there is one. */
export function publicNumbers(file: NumbersFile, env: NodeJS.ProcessEnv = process.env): PublicNumber[] {
  return file.numbers.map((n) => ({
    brand: n.brand,
    phoneNumberId: n.phoneNumberId,
    wabaId: n.wabaId ?? (env['WHATSAPP_WABA_ID']?.trim() || null),
    source: n.token ? 'saved' : env['WHATSAPP_ACCESS_TOKEN']?.trim() && env['WHATSAPP_PHONE_NUMBER_ID']?.trim() === n.phoneNumberId ? 'server' : 'none',
  }));
}

/** The name of the view of conversations that arrived on a number no client owns (such as the free test number before it is given to one). */
export const UNASSIGNED = 'unassigned';

/** The messages that belong to one client: those that arrived on, or were sent from, its number. `UNASSIGNED` gives those of numbers nobody owns. */
export function scopeMessages(file: WhatsAppFile, numbers: NumbersFile, scope: string): WhatsAppFile {
  const owned = new Set(numbers.numbers.map((n) => n.phoneNumberId));
  const wanted = scope === UNASSIGNED ? null : numberOfBrand(numbers, scope)?.phoneNumberId ?? '';
  return { messages: file.messages.filter((m) => (wanted === null ? !owned.has(m.phoneNumberId) : m.phoneNumberId === wanted)) };
}

/** What a client's number sends with, or null when it has no number, no usable token, or the server cannot read the saved one. */
export function brandConfig(file: NumbersFile, brand: string, env: NodeJS.ProcessEnv = process.env): WhatsAppConfig | null {
  const entry = numberOfBrand(file, brand);
  if (!entry) return null;
  try {
    return configFor(entry, entry.token ? parseKey(env['CHANNEL_KEY']) : Buffer.alloc(32), env);
  } catch (error) {
    console.error(`whatsapp: could not read the sending details of ${brand}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
