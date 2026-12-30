/** An online store connected to a customer's WhatsApp, from the store's call to the message, against a fake Meta. */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { changeCrm } from '../api/_crm/change-crm.ts';
import { POST as hook } from '../api/_public/whatsapp-store-hook.ts';
import { approvedTemplate, fakeMeta, manage, view, withWhatsApp, workspace } from '../dev/whatsapp-test-kit.ts';
import { loadWhatsApp } from './store.ts';
import { stopContact } from './whatsapp-crm.ts';
import { conversations } from './whatsapp.ts';

const CODE = 'shopify-signing-code-0123456789';
const BUYER = '919800000001';
const order = (more: Record<string, unknown> = {}) => ({ id: 55, name: '#1001', created_at: new Date().toISOString(), currency: 'INR', total_price: '1299.00', shipping_address: { first_name: 'Asha', phone: '9800000001', country_code: 'IN' }, line_items: [{ name: 'Mug', quantity: 1 }], ...more });

async function post(address: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; body: any }> {
  const response = await hook(new Request(address, { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.9', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }));
  return { status: response.status, body: await response.json() };
}
const sign = (raw: string, code: string): string => createHmac('sha256', code).update(raw).digest('base64');
const shopify = (address: string, topic: string, body: unknown, code = CODE, more: Record<string, string> = {}) => {
  const raw = JSON.stringify(body);
  return post(address, raw, { 'x-shopify-topic': topic, 'x-shopify-hmac-sha256': sign(raw, code), ...more });
};

async function shop(kind: 'shopify' | 'woocommerce' | 'custom' = 'shopify'): Promise<{ brand: string; address: string; secret: string; templateId: string }> {
  const brand = await workspace();
  const templateId = await approvedTemplate(brand, { name: 'order_step', body: 'Hi {{1}}, order {{2}}. Track: {{3}} Thank you.', examples: ['Asha', '1', 'x'] });
  const made = await manage({ action: 'setStore', kind, name: 'Asha Store', country: 'IN', ...(kind === 'shopify' ? { secret: CODE } : {}) });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  for (const event of ['confirmed', 'shipped']) {
    const on = await manage({ action: 'setStoreEvent', event, enabled: true, templateId, params: ['$customer_name', '$order_number', '$tracking_link'] });
    assert.equal(on.status, 200, JSON.stringify(on.body));
  }
  const shown = await view('store');
  return { brand, address: shown['store'].address, secret: String(made.body['secret'] ?? ''), templateId };
}

test('a Shopify order reaches the shopper once, however often the store says it', async () => {
  await withWhatsApp(async () => {
    const { address } = await shop();
    const sent = fakeMeta();
    const first = await shopify(address, 'orders/create', order());
    assert.deepEqual([first.status, first.body.result], [200, 'sent']);
    assert.deepEqual(sent.map((s) => [s.to, s.template, s.values]), [[BUYER, 'order_step', ['Asha', '#1001', 'not available yet']]]);
    const [again, twin] = await Promise.all([shopify(address, 'orders/create', order()), shopify(address, 'orders/create', order())]);
    assert.deepEqual([again.body.result, twin.body.result, sent.length], ['already', 'already', 1]);
    const shown = await view('store');
    assert.deepEqual(shown['store'].recent.map((r: any) => [r.event, r.number, r.result]), [['confirmed', '#1001', 'sent']]);
    assert.equal(JSON.stringify(shown).includes(BUYER), false, 'only the end of a number is listed');
  });
});

test('the chat shows the shopper by the name on the order, and a missing name adds none', async () => {
  await withWhatsApp(async () => {
    const { address, secret } = await shop('custom');
    fakeMeta();
    const key = { authorization: `Bearer ${secret}` };
    await post(address, { status: 'confirmed', order_id: 'A-1', phone: '9800000003', name: 'Meera' }, key);
    await post(address, { status: 'confirmed', order_id: 'A-2', phone: '9800000004' }, key);
    const listed = conversations((await loadWhatsApp()).file, Date.now());
    assert.deepEqual(Object.fromEntries(listed.map((c) => [c.contact, c.name])), { '919800000003': 'Meera', '919800000004': null });
  });
});

test('two calls at the same moment send one message', async () => {
  await withWhatsApp(async () => {
    const { address } = await shop();
    const sent = fakeMeta();
    await Promise.all([1, 2, 3].map(() => shopify(address, 'orders/create', order())));
    assert.equal(sent.length, 1);
  });
});

test('a parcel without a phone uses the one the order was made with', async () => {
  await withWhatsApp(async () => {
    const { address } = await shop();
    const sent = fakeMeta();
    await shopify(address, 'orders/create', order());
    const parcel = await shopify(address, 'fulfillments/create', { id: 9, order_id: 55, name: '#1001.1', status: 'success', tracking_url: 'https://t.example/1' });
    assert.equal(parcel.body.result, 'sent');
    assert.deepEqual([sent[1]?.to, sent[1]?.values], [BUYER, ['Asha', '#1001', 'https://t.example/1']]);
  });
});

test('a call that is not signed by the store changes nothing', async () => {
  await withWhatsApp(async () => {
    const { address } = await shop();
    const sent = fakeMeta();
    assert.equal((await shopify(address, 'orders/create', order(), 'another-code-0123456789')).status, 401);
    assert.equal((await post(address, order(), { 'x-shopify-topic': 'orders/create' })).status, 401);
    const other = new URL(address);
    other.searchParams.set('store', 'f'.repeat(32));
    assert.equal((await shopify(other.toString(), 'orders/create', order())).status, 404);
    assert.equal((await shopify(address.replace('brand=', 'brand=x'), 'orders/create', order())).status, 404);
    assert.equal(sent.length, 0);
    assert.ok((await view('store'))['store'].refusedAt, 'she is told that a call came with the wrong code');
  });
});

test('Shopify test messages, steps that are Off and events we do not use send nothing and answer well', async () => {
  await withWhatsApp(async () => {
    const { address } = await shop();
    const sent = fakeMeta();
    const trial = await shopify(address, 'orders/create', order(), CODE, { 'x-shopify-test': 'true' });
    assert.deepEqual([trial.status, trial.body.result], [200, 'test']);
    assert.deepEqual([(await shopify(address, 'orders/cancelled', order())).body.result], ['off']);
    assert.equal((await shopify(address, 'orders/updated', order())).body.result, 'ignored');
    assert.equal(sent.length, 0);
    assert.equal((await view('store'))['store'].recent[0].result, 'test');
  });
});

test('someone who wrote STOP, or left no number, gets nothing, and she can see why', async () => {
  await withWhatsApp(async () => {
    const { brand, address } = await shop();
    const sent = fakeMeta();
    await changeCrm(brand, (crm) => ({ crm: stopContact(crm, BUYER, Date.now()), extra: null }));
    assert.deepEqual([(await shopify(address, 'orders/create', order())).body.result], ['failed']);
    await shopify(address, 'orders/create', order({ id: 56, name: '#1002', shipping_address: {} }));
    assert.equal(sent.length, 0);
    const notes = (await view('store'))['store'].recent.map((r: any) => r.note);
    assert.match(notes[0], /phone number/);
    assert.match(notes[1], /asked not to be messaged/);
  });
});

test('WooCommerce: its first empty ping is welcomed, then the state of the order is sent', async () => {
  await withWhatsApp(async () => {
    const { address, secret } = await shop('woocommerce');
    assert.match(secret, /^[A-Za-z0-9]{40}$/, 'WooCommerce changes special characters in a secret');
    const sent = fakeMeta();
    assert.equal((await post(address, 'webhook_id=7', { 'content-type': 'application/x-www-form-urlencoded' })).status, 200);
    const woo = { id: 700, number: '700', status: 'processing', date_created_gmt: new Date().toISOString().slice(0, 19), billing: { first_name: 'Ravi', phone: '9800000002', country: 'IN' } };
    const raw = JSON.stringify(woo);
    const done = await post(address, raw, { 'x-wc-webhook-topic': 'order.updated', 'x-wc-webhook-signature': sign(raw, secret) });
    assert.deepEqual([done.status, done.body.result, sent[0]?.to], [200, 'sent', '919800000002']);
  });
});

test('WooCommerce always gets a good answer, so it never switches the webhook off', async () => {
  await withWhatsApp(async () => {
    const { address, secret } = await shop('woocommerce');
    fakeMeta(() => true);
    const raw = JSON.stringify({ id: 1, status: 'processing', billing: { phone: '9800000002', country: 'IN' } });
    const done = await post(address, raw, { 'x-wc-webhook-topic': 'order.created', 'x-wc-webhook-signature': sign(raw, secret) });
    assert.deepEqual([done.status, done.body.result], [200, 'failed']);
  });
});

test('a custom website sends the status with its key and is told what is wrong', async () => {
  await withWhatsApp(async () => {
    const { address, secret } = await shop('custom');
    const sent = fakeMeta();
    const key = { authorization: `Bearer ${secret}` };
    const good = await post(address, { status: 'shipped', order_id: 'A-1', phone: '9800000003', name: 'Meera', tracking_url: 'https://t.example/1' }, key);
    assert.deepEqual([good.status, good.body.result, sent[0]?.values], [200, 'sent', ['Meera', 'A-1', 'https://t.example/1']]);
    const bad = await post(address, { status: 'packed', order_id: 'A-1', phone: '9800000003' }, key);
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /status is one of/);
    assert.equal((await post(address, 'not json', key)).status, 400);
    assert.equal((await post(address, { status: 'shipped' }, { authorization: 'Bearer nope-nope-nope-nope-nope' })).status, 401);
  });
});

test('a step that failed before anything was sent can go out when the store says it again', async () => {
  await withWhatsApp(async () => {
    const { address } = await shop();
    const sent = fakeMeta();
    process.env['WHATSAPP_DAILY_CAP'] = '1';
    await shopify(address, 'orders/create', order());
    assert.equal((await shopify(address, 'orders/create', order({ id: 60, name: '#60' }))).body.result, 'failed');
    delete process.env['WHATSAPP_DAILY_CAP'];
    assert.equal((await shopify(address, 'orders/create', order({ id: 60, name: '#60' }))).body.result, 'sent');
    assert.equal(sent.length, 2);
  });
});

test('nothing goes out while sending is switched off', async () => {
  await withWhatsApp(async () => {
    const { address } = await shop();
    const sent = fakeMeta();
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'false';
    assert.equal((await shopify(address, 'orders/create', order())).body.result, 'failed');
    assert.equal(sent.length, 0);
    assert.equal((await manage({ action: 'setStoreEvent', event: 'delivered', enabled: true })).status, 503);
  });
});

test('the store is set up with checks, its code is kept encrypted and never shown again', async () => {
  await withWhatsApp(async () => {
    const { brand, templateId } = await shop();
    const onDisk = await readFile(join(process.env['LOCAL_STORE_DIR'] as string, `whatsapp-store-${brand}.json`), 'utf8');
    assert.equal(onDisk.includes(CODE), false);
    assert.equal(JSON.stringify(await view('store')).includes(CODE), false);
    const refused = async (body: Record<string, unknown>) => (await manage(body)).status;
    assert.equal(await refused({ action: 'setStore', kind: 'shopify', name: 'x', country: 'IN', secret: 'short' }), 400);
    assert.equal(await refused({ action: 'setStore', kind: 'magento', name: 'x', country: 'IN' }), 400);
    assert.equal(await refused({ action: 'setStore', kind: 'custom', name: 'x', country: 'ZZ' }), 400);
    const marketing = await approvedTemplate(brand, { name: 'offer', category: 'MARKETING', body: 'Sale today.' });
    assert.equal(await refused({ action: 'setStoreEvent', event: 'delivered', enabled: true, templateId: marketing, params: [] }), 400);
    assert.equal(await refused({ action: 'setStoreEvent', event: 'delivered', enabled: true, templateId, params: ['a'] }), 400);
    assert.equal(await refused({ action: 'setStoreEvent', event: 'delivered', enabled: true, templateId, params: ['$wrong', 'b', 'c'] }), 400);
    assert.equal(await refused({ action: 'setStoreEvent', event: 'packed', enabled: true, templateId, params: ['a', 'b', 'c'] }), 400);
    // Renaming keeps the address and the code.
    const before = (await view('store'))['store'].address;
    assert.equal((await manage({ action: 'setStore', kind: 'shopify', name: 'New name', country: 'AE' })).status, 200);
    const after = (await view('store'))['store'];
    assert.deepEqual([after.name, after.country, after.address], ['New name', 'AE', before]);
    assert.equal((await manage({ action: 'removeStore' })).status, 200);
    assert.equal((await view('store'))['store'], null);
  });
});

test('a new code replaces the old one at once', async () => {
  await withWhatsApp(async () => {
    const { address, secret } = await shop('custom');
    fakeMeta();
    const made = await manage({ action: 'newStoreSecret' });
    assert.notEqual(made.body['secret'], secret);
    const body = { status: 'shipped', order_id: 'A-1', phone: '9800000003' };
    assert.equal((await post(address, body, { authorization: `Bearer ${secret}` })).status, 401);
    assert.equal((await post(address, body, { authorization: `Bearer ${String(made.body['secret'])}` })).status, 200);
  });
});
