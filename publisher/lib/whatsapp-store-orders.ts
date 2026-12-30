/**
 * What an online store says about an order, read into one shape. Nothing here reads a file or sends anything (lib/whatsapp-store-run.ts does).
 * Everything a store sends is written by its shoppers or its plugins, so each value is checked, shortened and kept to one line.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { fullNumber } from './phone-country.js';
import { isRecord } from './whatsapp-crm-base.js';

export const STORE_KINDS = ['shopify', 'woocommerce', 'custom'] as const;
export type StoreKind = (typeof STORE_KINDS)[number];
export const ORDER_EVENTS = ['confirmed', 'shipped', 'delivered', 'cancelled'] as const;
export type OrderEvent = (typeof ORDER_EVENTS)[number];

export interface OrderUpdate {
  event: OrderEvent;
  /** The same order and step always gives the same key, so it is sent once however often the store says it. */
  key: string;
  orderId: string;
  /** The order number the shopper knows. */
  number: string;
  name: string;
  /** Digits with the country code, or null when the store gave none we can place. */
  phone: string | null;
  trackingLink: string;
  trackingNumber: string;
  total: string;
  items: string;
}

/** `ignored` is a normal message we have no use for; `wrong` is one the sender should put right. */
export type OrderReading = { kind: 'update'; update: OrderUpdate } | { kind: 'ignored'; why: string } | { kind: 'wrong'; why: string };

/** An order with many lines is large, and a store sends the whole of it. */
export const STORE_HOOK_MAX_BYTES = 1024 * 1024;

/** Editing an old order makes a store repeat its state, which must not reach the shopper months later. */
const TOO_OLD_MS = 45 * 24 * 3_600_000;
const MAX_ITEMS_LENGTH = 200;

const ignored = (why: string): OrderReading => ({ kind: 'ignored', why });

/** One line, without the marks our own templates use for a person's details. */
const tidy = (value: unknown, max: number): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).replace(/[\p{Cc}\s]+/gu, ' ').replace(/[{}]|\$(?=[A-Za-z_])/g, '').trim().slice(0, max)
    : '';
const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isRecord) : []);
const idOf = (value: unknown): string => {
  const id = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : typeof value === 'string' ? value.trim() : '';
  return /^[A-Za-z0-9#._/-]{1,64}$/.test(id) ? id : '';
};
const link = (value: unknown): string => (typeof value === 'string' && /^https?:\/\/[^\s"<>]{3,500}$/.test(value) ? value : '');
const isOld = (value: unknown, now: number): boolean => typeof value === 'string' && now - Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(value) ? value : `${value}Z`) > TOO_OLD_MS;

function money(amount: unknown, currency: unknown): string {
  const value = Number(amount);
  if ((typeof amount !== 'string' && typeof amount !== 'number') || amount === '' || !Number.isFinite(value) || typeof currency !== 'string') return '';
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).format(value);
  } catch {
    return '';
  }
}

function itemsOf(lines: unknown): string {
  const words = list(lines).flatMap((item) => {
    const name = tidy(item['name'] ?? item['title'], 60);
    const count = Number(item['quantity']);
    return name ? [count > 1 ? `${name} x${count}` : name] : [];
  });
  const all = words.join(', ');
  return all.length > MAX_ITEMS_LENGTH ? `${all.slice(0, MAX_ITEMS_LENGTH - 3).trimEnd()}...` : all;
}

/** The first number of these that can be placed, each read with the country it was given for, else the store's own. */
function phoneFrom(options: readonly { phone: unknown; country?: unknown }[], storeCountry: string): string | null {
  for (const { phone, country } of options) {
    const given = typeof country === 'string' ? country.trim().toUpperCase() : '';
    // An address in a country we do not know is never read as a number of the store's own country.
    const found = fullNumber(phone, given || storeCountry);
    if (found) return found;
  }
  return null;
}

export const hmacOf = (raw: Uint8Array, code: string): string => createHmac('sha256', code).update(raw).digest('base64');

/** Whether the store signed exactly these bytes with this code (Shopify and WooCommerce sign the same way). */
export function signatureMatches(raw: Uint8Array, signature: string, code: string): boolean {
  const wanted = createHmac('sha256', code).update(raw).digest();
  const given = Buffer.from(signature, 'base64');
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

export function readShopify(topic: string, body: unknown, country: string, now: number): OrderReading {
  const data = record(body);
  const id = idOf(data['id']);
  if (topic === 'orders/create' || topic === 'orders/cancelled') {
    if (!id) return ignored('no order in it');
    if (isOld(data['created_at'], now)) return ignored('an old order');
    const [ship, bill, buyer] = [record(data['shipping_address']), record(data['billing_address']), record(data['customer'])];
    const event = topic === 'orders/create' ? 'confirmed' : 'cancelled';
    return {
      kind: 'update',
      update: {
        event,
        key: `${id}:${event}`,
        orderId: id,
        number: tidy(data['name'], 40) || id,
        name: tidy(ship['first_name'], 60) || tidy(buyer['first_name'], 60) || tidy(bill['first_name'], 60),
        phone: phoneFrom([{ phone: ship['phone'], country: ship['country_code'] }, { phone: data['phone'] }, { phone: bill['phone'], country: bill['country_code'] }, { phone: buyer['phone'] }], country),
        trackingLink: '',
        trackingNumber: '',
        total: money(data['total_price'], data['currency']),
        items: itemsOf(data['line_items']),
      },
    };
  }
  if (topic === 'fulfillments/create' || topic === 'fulfillments/update') {
    const orderId = idOf(data['order_id']);
    if (!id || !orderId) return ignored('no parcel in it');
    if (isOld(data['created_at'], now)) return ignored('an old order');
    if (typeof data['status'] === 'string' && !['success', 'open', 'pending'].includes(data['status'])) return ignored('the parcel was cancelled');
    const event = topic === 'fulfillments/create' ? 'shipped' : data['shipment_status'] === 'delivered' ? 'delivered' : null;
    if (!event) return ignored('the parcel is still on its way');
    const to = record(data['destination']);
    return {
      kind: 'update',
      update: {
        event,
        key: `${orderId}:${event}:${id}`,
        orderId,
        // A parcel is named after its order: #1001.1 is the first parcel of #1001.
        number: tidy(data['name'], 40).replace(/\.\d+$/, '') || orderId,
        name: tidy(to['first_name'], 60),
        phone: phoneFrom([{ phone: to['phone'], country: to['country_code'] }], country),
        trackingLink: link(data['tracking_url']),
        trackingNumber: tidy(data['tracking_number'], 60),
        total: '',
        items: itemsOf(data['line_items']),
      },
    };
  }
  return ignored('not an order event we use');
}

/** What each WooCommerce state means to the shopper. `pending` and `on-hold` wait for the payment. */
const WOO_STATES: Readonly<Record<string, OrderEvent>> = { processing: 'confirmed', shipped: 'shipped', 'partial-shipped': 'shipped', delivered: 'delivered', cancelled: 'cancelled' };

/** The parcel as the usual shipment tracking plugins write it on the order. */
function wooTracking(order: Record<string, unknown>): { trackingLink: string; trackingNumber: string } {
  const found = list(order['meta_data']).find((m) => m['key'] === '_wc_shipment_tracking_items');
  const parcel = list(found?.['value']).at(-1) ?? {};
  return { trackingLink: link(parcel['custom_tracking_link']) || link(parcel['ast_tracking_link']) || link(parcel['formatted_tracking_link']), trackingNumber: tidy(parcel['tracking_number'], 60) };
}

/** `completedMeans`: shops use "completed" for either step, so the shop says which. */
export function readWoo(topic: string, body: unknown, country: string, completedMeans: 'shipped' | 'delivered', now: number): OrderReading {
  if (topic !== 'order.created' && topic !== 'order.updated') return ignored('not an order event we use');
  const order = record(body);
  const id = idOf(order['id']);
  const state = typeof order['status'] === 'string' ? order['status'] : '';
  if (!id || !state) return ignored('no order in it');
  if (isOld(order['date_created_gmt'], now)) return ignored('an old order');
  const event = state === 'completed' ? completedMeans : Object.hasOwn(WOO_STATES, state) ? WOO_STATES[state] : undefined;
  if (!event) return ignored('the order is in a state we send nothing for');
  const [bill, ship] = [record(order['billing']), record(order['shipping'])];
  return {
    kind: 'update',
    update: {
      event,
      key: `${id}:${event}`,
      orderId: id,
      number: tidy(order['number'], 40) || id,
      name: tidy(ship['first_name'], 60) || tidy(bill['first_name'], 60),
      phone: phoneFrom([{ phone: ship['phone'], country: ship['country'] }, { phone: bill['phone'], country: bill['country'] }], country),
      ...wooTracking(order),
      total: money(order['total'], order['currency']),
      items: itemsOf(order['line_items']),
    },
  };
}

/** A custom-built website sends only what happened; which message goes out is chosen in the app. */
export function readCustom(body: unknown, country: string): OrderReading {
  const wrong = (why: string): OrderReading => ({ kind: 'wrong', why });
  if (!isRecord(body)) return wrong('Send a JSON object with status, order_id and phone.');
  const event = ORDER_EVENTS.find((e) => e === body['status']);
  if (!event) return wrong(`status is one of: ${ORDER_EVENTS.join(', ')}.`);
  const orderId = idOf(body['order_id']);
  if (!orderId) return wrong('order_id is needed: letters, numbers and dashes, up to 64.');
  const parcel = body['shipment_id'] === undefined ? '' : idOf(body['shipment_id']);
  if (body['shipment_id'] !== undefined && !parcel) return wrong('shipment_id is letters, numbers and dashes, up to 64.');
  const given = typeof body['phone'] === 'number' ? String(body['phone']) : body['phone'];
  const phone = phoneFrom([{ phone: given, country: body['country'] }], country);
  if (!phone) return wrong('phone is needed: the number of the person who ordered, best with its country code.');
  return {
    kind: 'update',
    update: {
      event,
      key: `${orderId}:${event}${parcel ? `:${parcel}` : ''}`,
      orderId,
      number: tidy(body['order_number'], 40) || orderId,
      name: tidy(body['name'], 60),
      phone,
      trackingLink: link(body['tracking_url']),
      trackingNumber: tidy(body['tracking_number'], 60),
      total: tidy(body['total'], 40),
      items: tidy(body['items'], MAX_ITEMS_LENGTH),
    },
  };
}

/** The order details a message can use, and what stands in when the store did not send one. */
const FIELDS: Readonly<Record<string, (u: OrderUpdate, store: string) => string>> = {
  customer_name: (u) => u.name || 'there',
  order_number: (u) => u.number,
  tracking_link: (u) => u.trackingLink || 'not available yet',
  tracking_number: (u) => u.trackingNumber || 'not available yet',
  total: (u) => u.total || 'as shown in your order',
  items: (u) => u.items || 'your items',
  store_name: (_u, store) => store,
};
export const ORDER_FIELDS: readonly string[] = Object.keys(FIELDS);
const FIELD = /\$([a-z_]+)/g;

/** The `$fields` of a value we do not know, to refuse them when they are typed. */
export const unknownFields = (value: string): string[] => [...value.matchAll(FIELD)].map((m) => m[1] as string).filter((name) => !Object.hasOwn(FIELDS, name));

export const fillOrderValue = (value: string, update: OrderUpdate, storeName: string): string =>
  value.replace(FIELD, (whole, name: string) => (Object.hasOwn(FIELDS, name) ? (FIELDS[name] as (u: OrderUpdate, store: string) => string)(update, storeName) : whole));
