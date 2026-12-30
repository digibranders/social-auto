/**
 * POST /api/public/v1/store/hook?brand=<client>&store=<id>   an online store says what happened to an order. PUBLIC.
 *
 *   Shopify       X-Shopify-Topic, X-Shopify-Hmac-Sha256: signed with the store's own signing code
 *   WooCommerce   X-WC-Webhook-Topic, X-WC-Webhook-Signature: signed with the secret we made
 *   custom-built  Authorization: Bearer <the secret we made>, {"status": "shipped", "order_id": "1042", "phone": "+91...", ...}
 *
 * Nothing in the call chooses the message or the business: the customer chose the template in the app. A signed call is answered 200 whatever came of
 * it, because WooCommerce switches a webhook off after five bad answers; what went wrong is listed in the app.
 */
import { describeError, json } from '../../lib/http.js';
import { storeConfigured } from '../../lib/store.js';
import { isRecord } from '../../lib/whatsapp-crm-base.js';
import { noteWrong, takeHookCall, tooManyWrong } from '../../lib/whatsapp-flow-hook.js';
import { BRAND } from '../../lib/whatsapp-numbers.js';
import type { StoreConnection } from '../../lib/whatsapp-store-file.js';
import { hmacOf, STORE_HOOK_MAX_BYTES, readCustom, readShopify, readWoo, signatureMatches, type OrderReading } from '../../lib/whatsapp-store-orders.js';
import { noteCall, orderUpdate, storeFor } from '../../lib/whatsapp-store-run.js';

const CALLS_PER_MINUTE = 300;
const STORE_ID = /^[0-9a-f]{32}$/;
/** What WooCommerce sends, unsigned, when the webhook is first saved. */
const WOO_PING = /^webhook_id=\d{1,20}$/;

function isSigned(store: StoreConnection, code: string, headers: Headers, raw: Buffer): boolean {
  if (store.kind === 'shopify') return signatureMatches(raw, headers.get('x-shopify-hmac-sha256') ?? '', code);
  if (store.kind === 'woocommerce') return signatureMatches(raw, headers.get('x-wc-webhook-signature') ?? '', code);
  const token = /^Bearer (\S{1,200})$/.exec(headers.get('authorization') ?? '')?.[1] ?? '';
  // Compared as signatures of the same bytes, so the time taken says nothing about the secret.
  return signatureMatches(raw, hmacOf(raw, token), code);
}

function readOrder(store: StoreConnection, headers: Headers, body: unknown, now: number): OrderReading {
  if (store.kind === 'shopify') return readShopify(headers.get('x-shopify-topic') ?? '', body, store.country, now);
  if (store.kind === 'woocommerce') return readWoo(headers.get('x-wc-webhook-topic') ?? '', body, store.country, store.completedMeans, now);
  return readCustom(body, store.country);
}

export async function POST(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const brand = params.get('brand') ?? '';
  const id = params.get('store') ?? '';
  const now = Date.now();
  const address = request.headers.get('x-real-ip') ?? 'unknown';
  if (tooManyWrong(address, now)) return json(429, { error: 'Too many calls. Try again in a minute.' });
  if (!storeConfigured() || !process.env['EDIT_SECRET']) return json(503, { error: 'not available' });
  const found = BRAND.test(brand) && STORE_ID.test(id) ? await storeFor(brand, id).catch((error: unknown) => (console.error(`whatsapp store: ${brand}: ${describeError(error)}`), null)) : null;
  if (!found) {
    noteWrong(address, now);
    return json(404, { error: 'not found' });
  }
  const { store, code } = found;
  try {
    const raw = Buffer.from(await request.arrayBuffer());
    if (raw.length > STORE_HOOK_MAX_BYTES) return json(413, { error: 'request too large' });
    if (store.kind === 'woocommerce' && !request.headers.has('x-wc-webhook-signature') && WOO_PING.test(raw.toString('latin1'))) return json(200, { ok: true });
    if (!isSigned(store, code, request.headers, raw)) {
      noteWrong(address, now);
      await noteCall(brand, 'refusedAt', now);
      return json(401, { error: 'The signing code or key is not the one of this store.' });
    }
    if (!takeHookCall(`store:${id}`, now, CALLS_PER_MINUTE)) return json(429, { error: 'Too many calls. Try again in a minute.' });
    await noteCall(brand, 'calledAt', now);
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      return json(400, { error: 'Send JSON.' });
    }
    const reading = readOrder(store, request.headers, body, now);
    if (reading.kind === 'wrong') return json(400, { error: reading.why });
    if (reading.kind === 'ignored') return json(200, { ok: true, result: 'ignored', note: reading.why });
    const isTest = request.headers.get('x-shopify-test') === 'true' || (store.kind === 'custom' && isRecord(body) && body['test'] === true);
    const done = await orderUpdate(brand, reading.update, isTest, now);
    return json(200, { ok: true, ...done });
  } catch (error) {
    console.error(`whatsapp store: ${brand}: ${describeError(error)}`);
    return json(500, { error: 'That could not be done.' });
  }
}
