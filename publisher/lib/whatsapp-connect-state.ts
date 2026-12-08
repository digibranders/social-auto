/**
 * The "state" of a Google sign-in for the WhatsApp flows: it names the client and a one-time number, is signed with a key made from
 * CHANNEL_KEY, and runs out after ten minutes. It is checked when Google sends the person back, so a made-up or changed address cannot
 * connect an account to a client, and (with the number kept on our side, see lib/whatsapp-connectors.ts) one sign-in cannot be used twice.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { BRAND } from './whatsapp-numbers.js';

export const STATE_MS = 10 * 60_000;

const macOf = (payload: string, key: Buffer): string => createHmac('sha256', createHmac('sha256', key).update('whatsapp-google-connect').digest()).update(payload).digest('base64url');

export function signState(input: { brand: string; nonce: string }, key: Buffer, now: number): string {
  const payload = Buffer.from(JSON.stringify({ b: input.brand, n: input.nonce, e: now + STATE_MS })).toString('base64url');
  return `${payload}.${macOf(payload, key)}`;
}

/** The client and number a good state was made for, or null for anything else (changed, expired, made up). */
export function verifyState(state: string, key: Buffer, now: number): { brand: string; nonce: string } | null {
  const parts = state.split('.');
  if (parts.length !== 2) return null;
  const [payload, mac] = parts as [string, string];
  const expected = Buffer.from(macOf(payload, key));
  const given = Buffer.from(mac);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let data: unknown;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null) return null;
  const { b, n, e } = data as Record<string, unknown>;
  if (typeof b !== 'string' || !BRAND.test(b) || typeof n !== 'string' || !/^[0-9a-f]{16,64}$/.test(n) || typeof e !== 'number' || e < now) return null;
  return { brand: b, nonce: n };
}
