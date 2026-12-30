/** Reading what an online store says about an order: Shopify, WooCommerce and a custom-built website. */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { fullNumber } from './phone-country.ts';
import { fillOrderValue, readCustom, readShopify, readWoo, signatureMatches } from './whatsapp-store-orders.ts';

const NOW = Date.parse('2026-12-30T10:00:00Z');

test('a number typed without its country code gets the country it belongs to', () => {
  assert.equal(fullNumber('98000 00001', 'IN'), '919800000001');
  assert.equal(fullNumber('09800000001', 'IN'), '919800000001');
  assert.equal(fullNumber('919800000001', 'IN'), '919800000001');
  assert.equal(fullNumber('+44 7700 900123', 'IN'), '447700900123');
  assert.equal(fullNumber('0044 7700 900123', 'IN'), '447700900123');
  assert.equal(fullNumber('050 123 4567', 'AE'), '971501234567');
  assert.equal(fullNumber('(415) 555-0100', 'US'), '14155550100');
});

test('a number that cannot be placed is not guessed', () => {
  assert.equal(fullNumber('12345', 'IN'), null);
  assert.equal(fullNumber('9800000001', 'ZZ'), null);
  assert.equal(fullNumber('', 'IN'), null);
  assert.equal(fullNumber(undefined, 'IN'), null);
});

test('a signature is checked on the exact bytes', () => {
  const raw = Buffer.from('{"id":1}');
  const good = createHmac('sha256', 'code').update(raw).digest('base64');
  assert.equal(signatureMatches(raw, good, 'code'), true);
  assert.equal(signatureMatches(raw, good, 'other'), false);
  assert.equal(signatureMatches(Buffer.from('{"id": 1}'), good, 'code'), false);
  assert.equal(signatureMatches(raw, '', 'code'), false);
  assert.equal(signatureMatches(raw, 'not base64 at all', 'code'), false);
});

const shopifyOrder = {
  id: 55,
  name: '#1001',
  created_at: '2026-12-30T09:00:00Z',
  currency: 'INR',
  total_price: '1299.00',
  phone: null,
  customer: { first_name: 'Asha', phone: null },
  shipping_address: { first_name: 'Asha', phone: '98000 00001', country_code: 'IN' },
  line_items: [{ name: 'Blue shirt', quantity: 2 }, { name: 'Cap', quantity: 1 }],
};

test('Shopify: a new order is confirmed, with its number, name, items and total', () => {
  const read = readShopify('orders/create', shopifyOrder, 'IN', NOW);
  assert.equal(read.kind, 'update');
  if (read.kind !== 'update') return;
  assert.deepEqual(read.update, { event: 'confirmed', key: '55:confirmed', orderId: '55', number: '#1001', name: 'Asha', phone: '919800000001', trackingLink: '', trackingNumber: '', total: '₹1,299.00', items: 'Blue shirt x2, Cap' });
});

test('Shopify: each parcel is shipped once, and delivered when the courier says so', () => {
  const parcel = { id: 9, order_id: 55, name: '#1001.1', status: 'success', created_at: '2026-12-30T09:30:00Z', tracking_number: 'TRK1', tracking_url: 'https://track.example/TRK1', shipment_status: null, destination: { first_name: 'Asha', phone: '+919800000001', country_code: 'IN' }, line_items: [] };
  const shipped = readShopify('fulfillments/create', parcel, 'IN', NOW);
  assert.ok(shipped.kind === 'update');
  assert.deepEqual([shipped.update.event, shipped.update.key, shipped.update.number, shipped.update.trackingLink], ['shipped', '55:shipped:9', '#1001', 'https://track.example/TRK1']);
  assert.equal(readShopify('fulfillments/update', { ...parcel, shipment_status: 'in_transit' }, 'IN', NOW).kind, 'ignored');
  const delivered = readShopify('fulfillments/update', { ...parcel, shipment_status: 'delivered' }, 'IN', NOW);
  assert.ok(delivered.kind === 'update' && delivered.update.key === '55:delivered:9');
  assert.equal(readShopify('fulfillments/create', { ...parcel, status: 'cancelled' }, 'IN', NOW).kind, 'ignored');
});

test('Shopify: a cancelled order, and events we do not use', () => {
  const cancelled = readShopify('orders/cancelled', shopifyOrder, 'IN', NOW);
  assert.ok(cancelled.kind === 'update' && cancelled.update.event === 'cancelled');
  assert.equal(readShopify('orders/updated', shopifyOrder, 'IN', NOW).kind, 'ignored');
  assert.equal(readShopify('orders/create', { hello: 1 }, 'IN', NOW).kind, 'ignored');
});

test('a tracking address that is not a web address is dropped', () => {
  const read = readShopify('fulfillments/create', { id: 1, order_id: 2, name: '#2.1', status: 'success', tracking_url: 'javascript:alert(1)' }, 'IN', NOW);
  assert.ok(read.kind === 'update' && read.update.trackingLink === '');
});

const wooOrder = {
  id: 700,
  number: '700',
  status: 'processing',
  date_created_gmt: '2026-12-30T09:00:00',
  currency: 'INR',
  total: '499.00',
  billing: { first_name: 'Ravi', phone: '9800000002', country: 'IN' },
  shipping: { first_name: '', phone: '', country: '' },
  line_items: [{ name: 'Mug', quantity: 1 }],
  meta_data: [],
};

test('WooCommerce: the state of the order decides the update', () => {
  const event = (status: string, completed: 'shipped' | 'delivered' = 'shipped') => {
    const read = readWoo('order.updated', { ...wooOrder, status }, 'IN', completed, NOW);
    return read.kind === 'update' ? read.update.event : null;
  };
  assert.deepEqual(['pending', 'on-hold', 'processing', 'completed', 'shipped', 'delivered', 'cancelled', 'refunded', 'failed'].map((s) => event(s)), [null, null, 'confirmed', 'shipped', 'shipped', 'delivered', 'cancelled', null, null]);
  assert.equal(event('completed', 'delivered'), 'delivered');
  assert.equal(readWoo('product.updated', wooOrder, 'IN', 'shipped', NOW).kind, 'ignored');
});

test('WooCommerce: the tracking plugin gives the link and number', () => {
  const meta_data = [{ key: '_wc_shipment_tracking_items', value: [{ tracking_number: 'W1', custom_tracking_link: 'https://t.example/W1' }] }];
  const read = readWoo('order.updated', { ...wooOrder, status: 'completed', meta_data }, 'IN', 'shipped', NOW);
  assert.ok(read.kind === 'update');
  assert.deepEqual([read.update.trackingNumber, read.update.trackingLink, read.update.phone, read.update.number], ['W1', 'https://t.example/W1', '919800000002', '700']);
});

test('an old order that is only edited now sends nothing', () => {
  assert.equal(readWoo('order.updated', { ...wooOrder, date_created_gmt: '2026-08-01T09:00:00' }, 'IN', 'shipped', NOW).kind, 'ignored');
  assert.equal(readShopify('orders/cancelled', { ...shopifyOrder, created_at: '2026-08-01T09:00:00Z' }, 'IN', NOW).kind, 'ignored');
});

test('custom website: a small message with the status, checked strictly', () => {
  const read = readCustom({ status: 'shipped', order_id: 'A-1', phone: '9800000003', name: 'Meera', tracking_url: 'https://t.example/1', total: 'Rs 500' }, 'IN');
  assert.ok(read.kind === 'update');
  assert.deepEqual([read.update.event, read.update.key, read.update.number, read.update.phone, read.update.total], ['shipped', 'A-1:shipped', 'A-1', '919800000003', 'Rs 500']);
  const parcel = readCustom({ status: 'shipped', order_id: 'A-1', shipment_id: 'p2', phone: '9800000003' }, 'IN');
  assert.ok(parcel.kind === 'update' && parcel.update.key === 'A-1:shipped:p2');
  for (const bad of [{ status: 'packed', order_id: '1', phone: '9800000003' }, { status: 'shipped', phone: '9800000003' }, { status: 'shipped', order_id: '1' }, [], 'x', { status: 'shipped', order_id: '1', phone: '12' }]) {
    assert.equal(readCustom(bad, 'IN').kind, 'wrong', JSON.stringify(bad));
  }
});

test('the words of a message take the order values, with something readable when one is missing', () => {
  const read = readShopify('orders/create', { ...shopifyOrder, customer: {}, shipping_address: { phone: '9800000001', country_code: 'IN' } }, 'IN', NOW);
  assert.ok(read.kind === 'update');
  assert.equal(fillOrderValue('Hi $customer_name, $order_number: $items', read.update, 'Asha Store'), 'Hi there, #1001: Blue shirt x2, Cap');
  assert.equal(fillOrderValue('$tracking_link', read.update, 'Asha Store'), 'not available yet');
  assert.equal(fillOrderValue('From $store_name', read.update, 'Asha Store'), 'From Asha Store');
});

test('what a store sends cannot break a message or put in our own fields', () => {
  const read = readShopify('orders/create', { ...shopifyOrder, shipping_address: { first_name: 'A\n\n  sha $phone_number {name}', phone: '9800000001', country_code: 'IN' } }, 'IN', NOW);
  assert.ok(read.kind === 'update');
  const text = fillOrderValue('$customer_name', read.update, 's');
  assert.equal(/\n|\$|\{|\}/.test(text), false, text);
});
