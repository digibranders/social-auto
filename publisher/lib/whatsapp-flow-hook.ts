/**
 * Starting a flow from outside: another system calls a flow's web address. This is a public entry, so everything here refuses by default:
 * the token is long, random and per flow (only its hash is kept), wrong guesses are limited per address, calls per flow are counted only once the token matches, and the run
 * itself only starts for an existing contact who agreed to messages (see startForContact).
 */
import { timingSafeEqual } from 'node:crypto';
import { digitsOf } from './whatsapp-crm.js';
import { hashHookToken } from './whatsapp-flow-edit.js';
import { isRecord } from './whatsapp-crm-base.js';

export const HOOK_MAX_BYTES = 4 * 1024;
export const HOOK_PER_MINUTE = 60;
const MAX_VARIABLES = 10;
const MAX_VALUE = 200;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,29}$/;
/** Names a run fills in itself, which a caller may not set. */
const OWN: ReadonlySet<string> = new Set(['name', 'phone', 'first_name', 'last_name', 'email', 'company', 'website']);

export const HOOK_WRONG_PER_MINUTE = 20;

const windows = new Map<string, { minute: number; calls: number }>();
const wrong = new Map<string, { minute: number; calls: number }>();

/** Adds one to a key's count for this minute and returns it, or null when the table is full of other keys. */
function count(table: Map<string, { minute: number; calls: number }>, key: string, now: number): number | null {
  const minute = Math.floor(now / 60_000);
  const current = table.get(key);
  if (current && current.minute === minute) return ++current.calls;
  // Old minutes are dropped, so made-up keys cannot grow the map for ever.
  if (table.size >= 1000) for (const [k, w] of table) if (w.minute !== minute) table.delete(k);
  if (table.size >= 1000) return null;
  table.set(key, { minute, calls: 1 });
  return 1;
}

/** Counts a call against the minute of a flow or a store and says whether it is still within the limit. Kept in memory: the publisher is one process. */
export function takeHookCall(key: string, now: number, perMinute: number = HOOK_PER_MINUTE): boolean {
  const calls = count(windows, key, now);
  return calls !== null && calls <= perMinute;
}

/** Whether this address has guessed wrong too often in this minute. */
export function tooManyWrong(address: string, now: number): boolean {
  const current = wrong.get(address);
  return current !== undefined && current.minute === Math.floor(now / 60_000) && current.calls >= HOOK_WRONG_PER_MINUTE;
}
export const noteWrong = (address: string, now: number): void => void count(wrong, address, now);

export function tokenMatches(token: string, hash: string | undefined): boolean {
  if (!token || !hash) return false;
  return timingSafeEqual(Buffer.from(hashHookToken(token), 'hex'), Buffer.from(hash, 'hex'));
}

/** What a caller may send, or null when it is not usable. */
export function readHookBody(raw: unknown): { phone: string; variables: Record<string, string> } | null {
  if (!isRecord(raw)) return null;
  const phone = digitsOf(raw['phone']);
  if (!/^\d{7,15}$/.test(phone)) return null;
  const given = raw['variables'] === undefined ? {} : raw['variables'];
  if (!isRecord(given)) return null;
  const entries = Object.entries(given);
  if (entries.length > MAX_VARIABLES) return null;
  const variables: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!VARIABLE.test(key) || OWN.has(key) || (typeof value !== 'string' && typeof value !== 'number')) return null;
    variables[key] = String(value).slice(0, MAX_VALUE);
  }
  return { phone, variables };
}
