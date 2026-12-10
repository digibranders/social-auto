/**
 * Tells a business's own system about new messages and how its sent ones did (delivered, read, failed), on the events address it saved. Best effort: it never fails Meta's webhook. The request goes through safeFetch, so an address that resolves to a private network is
 * refused.
 */
import { createHmac } from 'node:crypto';
import { decrypt, parseKey } from './crypto.js';
import { describeError } from './http.js';
import { loadWhatsAppCrm, loadWhatsAppNumbers } from './store.js';
import type { EventsTarget } from './whatsapp-crm.js';
import { logDelivery } from './whatsapp-developers.js';
import { safeFetch, type SafeRequest, type SafeResponse } from './whatsapp-net.js';
import { brandOfNumber } from './whatsapp-numbers.js';
import type { WhatsAppFile, WhatsAppMessage } from './whatsapp.js';

const MAX_PER_POST = 20;
const NOTIFIED: ReadonlySet<string> = new Set(['delivered', 'read', 'failed']);

type Send = (request: SafeRequest) => Promise<SafeResponse>;

const withoutQuery = (address: string): string => {
  const url = new URL(address);
  return `${url.origin}${url.pathname}`;
};

/** Signs one event, posts it to the business's address and records how that went. An address that reaches a private network is never called. */
export async function postEvent(brand: string, target: EventsTarget, payload: { event: string } & Record<string, unknown>, now: number, send: Send = safeFetch): Promise<void> {
  const secret = decrypt(target.secret, parseKey(process.env['CHANNEL_KEY']));
  const body = JSON.stringify(payload);
  let code: number | undefined;
  try {
    const response = await send({
      method: 'POST',
      url: target.url,
      headers: { 'Content-Type': 'application/json', 'X-Social-Signature': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`, 'X-Social-Timestamp': String(now) },
      body,
    });
    code = response.status;
    if (code < 200 || code >= 300) console.error(`whatsapp events: ${brand}: the receiver answered ${code}`);
  } catch (error) {
    console.error(`whatsapp events: ${brand}: ${describeError(error)}`);
  }
  await logDelivery(brand, { at: new Date(now).toISOString(), event: payload.event, url: withoutQuery(target.url), ok: code !== undefined && code >= 200 && code < 300, ...(code === undefined ? {} : { code }) });
}

async function notifyOne(brand: string, message: WhatsAppMessage, now: number, send: Send): Promise<void> {
  const { file } = await loadWhatsAppCrm(brand);
  if (!file.events) return;
  const event = `message.${message.status}`;
  await postEvent(brand, file.events, { event, brand, id: message.id, to: message.contact, status: message.status, at: new Date(now).toISOString(), ...(message.error ? { error: message.error } : {}) }, now, send);
}

/** `before` and `after` are the kept messages around one webhook post; only a status that really changed is told, so Meta's retries are not repeated to the business. */
export async function notifyStatuses(before: WhatsAppFile, after: WhatsAppFile, now: number, send: Send = safeFetch): Promise<void> {
  const known = new Map(before.messages.map((m) => [m.id, m.status]));
  const changed = after.messages.filter((m) => m.direction === 'out' && m.status !== undefined && NOTIFIED.has(m.status) && known.has(m.id) && known.get(m.id) !== m.status);
  if (changed.length === 0) return;
  const { file: numbers } = await loadWhatsAppNumbers();
  await Promise.all(
    changed.slice(0, MAX_PER_POST).map(async (message) => {
      const brand = brandOfNumber(numbers, message.phoneNumberId);
      if (brand) await notifyOne(brand, message, now, send).catch((error: unknown) => console.error(`whatsapp events: ${brand}: ${describeError(error)}`));
    }),
  );
}
