import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { changeCrm } from '../api/_crm/change-crm.ts';
import { POST as publicSend, resetPublicLimits } from '../api/_public/whatsapp-send.ts';
import { GET as whatsappGet, POST as whatsappPost } from '../api/_v1/whatsapp.ts';
import { POST as workspacesPost } from '../api/_v1/workspaces.ts';
import { call, CHANNEL_KEY, KEY, OTHER_KEY, withProducts } from '../dev/product-test-kit.ts';
import { matchRoute } from '../server/routes.ts';
import { encrypt } from './crypto.ts';
import { loadWhatsAppCrm, saveWhatsAppNumbers } from './store.ts';
import { apiKeyAllowed } from './whatsapp-api-keys.ts';
import { onIncoming } from './whatsapp-automation.ts';
import { appendBounded, MAX_LOG_ENTRIES } from './whatsapp-api-log.ts';
import { notifyStatuses } from './whatsapp-event-notify.ts';
import { addContact, createTemplate, setTemplateStatus, stopContact } from './whatsapp-crm.ts';

const act = { 'x-social-actor': 'user_42' };
const ENV = ['EDIT_SECRET', 'SOCIAL_PUBLISHING_ENABLED', 'WHATSAPP_DAILY_CAP', 'WHATSAPP_GRAPH_URL', 'WHATSAPP_BUSINESSES'] as const;

async function withWhatsApp(run: () => Promise<void>): Promise<void> {
  await withProducts(async () => {
    const before = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
    process.env['EDIT_SECRET'] = 'edit-secret';
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
    delete process.env['WHATSAPP_DAILY_CAP'];
    delete process.env['WHATSAPP_GRAPH_URL'];
    delete process.env['WHATSAPP_BUSINESSES'];
    resetPublicLimits();
    try {
      await run();
    } finally {
      for (const name of ENV) {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      }
    }
  });
}

let sent: Array<{ url: string; body: any }> = [];
const fakeMeta = () => {
  sent = [];
  return mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : null });
    return Response.json({ messages: [{ id: `wamid.out-${sent.length}` }] });
  });
};

async function workspace(externalId: string, phoneNumberId: string): Promise<string> {
  const made = await call(workspacesPost, '/api/v1/workspaces', { json: { externalId, name: externalId } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const brand = String((made.body['workspace'] as { id: string }).id);
  const { loadWhatsAppNumbers } = await import('./store.ts');
  const { file, etag } = await loadWhatsAppNumbers();
  await saveWhatsAppNumbers({ numbers: [...file.numbers, { brand, phoneNumberId, wabaId: '999000111', token: encrypt(`TOKEN-${brand}`, Buffer.from(CHANNEL_KEY, 'hex')) }] }, etag);
  return brand;
}

/** An approved utility template "order_update" with two body values, and an approved marketing one "spring_offer". */
async function templates(brand: string): Promise<void> {
  await changeCrm(brand, (crm) => {
    const first = createTemplate(crm, { name: 'order_update', language: 'en', category: 'UTILITY', body: 'Hi {{1}}, order {{2}} is on the way.', examples: ['Asha', '99'] }, Date.now());
    const second = createTemplate(first.crm, { name: 'spring_offer', language: 'en', category: 'MARKETING', body: 'Spring offer today.' }, Date.now());
    let next = setTemplateStatus(second.crm, first.template.id, 'approved');
    next = setTemplateStatus(next, second.template.id, 'approved');
    return { crm: next, extra: null };
  });
}

const manage = (externalId: string, body: Record<string, unknown>, key?: string) =>
  call(whatsappPost, '/api/v1/whatsapp', { json: { externalId, ...body }, headers: act, ...(key ? { key } : {}) });
const developers = async (externalId: string) => {
  const answer = await call(whatsappGet, `/api/v1/whatsapp?externalId=${externalId}&view=developers`);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body as any;
};
async function newKey(externalId: string, name = 'Server'): Promise<{ id: string; key: string }> {
  const made = await manage(externalId, { action: 'createApiKey', name });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  return made.body as any;
}

const GOOD = { template_name: 'order_update', contact_phone: '919800000001', body_data: { '1': 'Asha', '2': '42' } };

async function send(key: string | null, body: unknown = GOOD, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const response = await publicSend(
    new Request('https://x/api/public/v1/messages/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.7', ...(key === null ? {} : { authorization: `Bearer ${key}` }), ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
  return { status: response.status, body: await response.json() };
}

const stored = async (name: string): Promise<string> => readFile(join(process.env['LOCAL_STORE_DIR'] as string, name), 'utf8').catch(() => '');

test('a key has a prefix, is shown once, only its hash is kept, and at most three exist', async () => {
  await withWhatsApp(async () => {
    await workspace('shop-1', '111222333');
    const first = await newKey('shop-1', 'Production server');
    assert.match(first.key, /^bbwa_[A-Za-z0-9_-]{43}$/);
    const onDisk = await stored('whatsapp-api-keys.json');
    assert.ok(onDisk.includes(first.id) && !onDisk.includes(first.key) && !onDisk.includes(first.key.slice(5)), 'only a hash is stored');
    const listed = await developers('shop-1');
    assert.deepEqual(listed.keys.map((k: any) => [k.id, k.name]), [[first.id, 'Production server']]);
    assert.equal(JSON.stringify(listed).includes(first.key), false);
    assert.equal(JSON.stringify(listed).includes('hash'), false);
    await newKey('shop-1', 'two');
    await newKey('shop-1', 'three');
    const fourth = await manage('shop-1', { action: 'createApiKey', name: 'four' });
    assert.deepEqual([fourth.status, fourth.body['code']], [409, 'OVER_LIMIT']);
    assert.equal((await manage('shop-1', { action: 'createApiKey', name: '  ' })).status, 400);
    assert.equal((await manage('shop-1', { action: 'createApiKey', name: 'x'.repeat(61) })).status, 400);
  });
});

test('keys belong to one business: another cannot see, revoke or send through it', async () => {
  await withWhatsApp(async () => {
    const one = await workspace('shop-1', '111222333');
    const two = await workspace('shop-2', '444555666');
    await templates(one);
    await templates(two);
    const key = await newKey('shop-1');
    assert.deepEqual((await developers('shop-2')).keys, []);
    assert.equal((await manage('shop-2', { action: 'revokeApiKey', id: key.id })).status, 404);
    assert.equal((await manage('shop-1', { action: 'revokeApiKey', id: key.id }, OTHER_KEY)).status, 404, 'another product');
    const meta = fakeMeta();
    try {
      assert.equal((await send(key.key)).status, 200);
      assert.equal(sent.length, 1);
      assert.match(sent[0]!.url, /\/111222333\/messages$/, 'goes out from her own number only');
    } finally {
      meta.mock.restore();
    }
    assert.deepEqual((await developers('shop-2')).requests, []);
    assert.equal((await loadWhatsAppCrm(two)).file.usage, undefined);
  });
});

test('authentication fails the same way for no key, a wrong key, a revoked key and the product key', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace('shop-1', '111222333');
    await templates(brand);
    const key = await newKey('shop-1');
    assert.equal((await manage('shop-1', { action: 'revokeApiKey', id: key.id })).status, 200);
    const meta = fakeMeta();
    try {
      const answers = [await send(null), await send('nonsense'), await send(`bbwa_${'a'.repeat(43)}`), await send(key.key), await send(KEY), await send('edit-secret')];
      for (const answer of answers) assert.deepEqual([answer.status, answer.body], [401, { status: 'error', code: 'UNAUTHORIZED', error: 'unauthorized' }]);
      assert.equal(sent.length, 0);
    } finally {
      meta.mock.restore();
    }
  });
});

test('a key stops working when its business is taken off WHATSAPP_BUSINESSES', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace('shop-1', '111222333');
    await templates(brand);
    const key = await newKey('shop-1');
    const meta = fakeMeta();
    try {
      process.env['WHATSAPP_BUSINESSES'] = ' Shop-1 ,shop-9';
      assert.equal((await send(key.key)).status, 200);
      for (const list of ['shop-9', '']) {
        process.env['WHATSAPP_BUSINESSES'] = list;
        const refused = await send(key.key);
        assert.deepEqual([refused.status, refused.body], [401, { status: 'error', code: 'UNAUTHORIZED', error: 'unauthorized' }], `list "${list}"`);
      }
      assert.equal(sent.length, 1);
    } finally {
      meta.mock.restore();
    }
  });
});

test('a business\'s further brands follow the business on the list', () => {
  const env = { WHATSAPP_BUSINESSES: 'abc' };
  assert.equal(apiKeyAllowed({ product: 'brandbasket', externalId: 'abc:second' }, env), true);
  assert.equal(apiKeyAllowed({ product: 'brandbasket', externalId: 'abcd' }, env), false);
  assert.equal(apiKeyAllowed({ product: 'otherapp', externalId: 'zzz' }, env), true);
  assert.equal(apiKeyAllowed({ product: 'brandbasket', externalId: 'zzz' }, {}), true);
});

test('a new message is not posted to a private address, and the attempt is in the delivery log', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace('shop-1', '111222333');
    await changeCrm(brand, (crm) => ({ crm: { ...crm, events: { url: 'https://10.0.0.5/hook?token=hidden', secret: encrypt('s'.repeat(48), Buffer.from(CHANNEL_KEY, 'hex')) } }, extra: null }));
    const meta = fakeMeta();
    try {
      await onIncoming([{ id: 'in-1', from: '919855000001', name: 'Rhea', type: 'text', text: 'hello', at: new Date().toISOString(), phoneNumberId: '111222333' }], Date.now());
      let deliveries: any[] = [];
      for (let i = 0; i < 100 && deliveries.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        deliveries = (await developers('shop-1')).deliveries;
      }
      assert.deepEqual(deliveries.map((d: any) => [d.event, d.url, d.ok, d.code]), [['message.received', 'https://10.0.0.5/hook', false, undefined]]);
      assert.equal(sent.some((s) => s.url.includes('10.0.0.5')), false);
    } finally {
      meta.mock.restore();
    }
  });
});

test('repeated bad keys from one address are slowed down', async () => {
  await withWhatsApp(async () => {
    let last = 0;
    for (let i = 0; i < 25; i++) last = (await send(`bbwa_${'b'.repeat(43)}`)).status;
    assert.equal(last, 429);
    assert.equal((await send('nonsense', GOOD, { 'x-real-ip': '198.51.100.2' })).status, 401, 'another address is not affected');
  });
});

test('the body is checked strictly', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace('shop-1', '111222333');
    await templates(brand);
    const { key } = await newKey('shop-1');
    const meta = fakeMeta();
    try {
      const bad: unknown[] = [
        'not json',
        [],
        { ...GOOD, extra: 1 },
        { ...GOOD, contact_phone: '12' },
        { ...GOOD, contact_phone: ['919800000001', '919800000002'] },
        { ...GOOD, template_name: 5 },
        { ...GOOD, template_name: 'missing' },
        { ...GOOD, body_data: { '1': 'Asha' } },
        { ...GOOD, body_data: { '1': 'Asha', '2': '42', '3': 'x' } },
        { ...GOOD, body_data: { '1': 'Asha', '2': 5 } },
        { ...GOOD, body_data: { '1': 'Asha', '2': 'a\nb' } },
        { ...GOOD, body_data: { '1': 'Asha', '2': 'x'.repeat(1025) } },
        { ...GOOD, header_data: { '1': 'x' } },
      ];
      for (const body of bad) {
        const answer = await send(key, body);
        assert.ok(answer.status === 400 || answer.status === 404, `${JSON.stringify(body)} -> ${answer.status}`);
      }
      assert.equal((await send(key, { ...GOOD, filler: 'x'.repeat(20_000) })).status, 413);
      assert.equal((await send(key, GOOD, { 'content-type': 'text/plain' })).status, 415);
      assert.equal(sent.length, 0);
    } finally {
      meta.mock.restore();
    }
  });
});

test('an approved template is sent with its values, kept in the chat and counted', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace('shop-1', '111222333');
    await templates(brand);
    const { key } = await newKey('shop-1');
    const meta = fakeMeta();
    try {
      const answer = await send(key, { ...GOOD, contact_phone: '+919800000001' });
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      assert.equal(answer.body.message_id, 'wamid.out-1');
      assert.equal(sent[0]!.body.to, '919800000001');
      assert.deepEqual(sent[0]!.body.template.components, [{ type: 'body', parameters: [{ type: 'text', text: 'Asha' }, { type: 'text', text: '42' }] }]);
      assert.equal((await loadWhatsAppCrm(brand)).file.usage?.sent, 1);
    } finally {
      meta.mock.restore();
    }
    const view = await developers('shop-1');
    assert.equal(view.requests.length, 1);
    assert.deepEqual([view.requests[0].status, view.requests[0].template, view.requests[0].to], [200, 'order_update', '••••0001']);
    assert.ok(view.keys[0].lastUsedAt);
    const log = await stored(`whatsapp-api-log-${brand}.json`);
    assert.ok(!log.includes('919800000001') && !log.includes(key) && !log.includes('Asha'), 'no full number, key or value in the log');
    assert.match(view.sendUrl, /\/api\/public\/v1\/messages\/send$/);
  });
});

test('STOP, a refusal of consent and a marketing template without agreement are obeyed', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace('shop-1', '111222333');
    await templates(brand);
    await changeCrm(brand, (crm) => ({ crm: stopContact(addContact(crm, { phone: '919800000002', optIn: 'yes' }, Date.now()), '919800000001', Date.now()), extra: null }));
    const { key } = await newKey('shop-1');
    const meta = fakeMeta();
    try {
      const stopped = await send(key);
      assert.deepEqual([stopped.status, stopped.body.code], [409, 'NOT_ALLOWED']);
      const marketing = await send(key, { template_name: 'spring_offer', contact_phone: '919800000003' });
      assert.deepEqual([marketing.status, marketing.body.code], [409, 'NOT_ALLOWED']);
      assert.equal(sent.length, 0);
      assert.equal((await send(key, { template_name: 'spring_offer', contact_phone: '919800000002' })).status, 200);
    } finally {
      meta.mock.restore();
    }
  });
});

test('the daily limit holds, also for calls made at the same moment', async () => {
  await withWhatsApp(async () => {
    process.env['WHATSAPP_DAILY_CAP'] = '2';
    const brand = await workspace('shop-1', '111222333');
    await templates(brand);
    const { key } = await newKey('shop-1');
    const meta = fakeMeta();
    try {
      const answers = await Promise.all([send(key), send(key), send(key), send(key)]);
      assert.deepEqual(answers.map((a) => a.status).sort(), [200, 200, 429, 429]);
      assert.equal(answers.find((a) => a.status === 429)!.body.code, 'DAILY_LIMIT');
      assert.equal(sent.length, 2);
    } finally {
      meta.mock.restore();
    }
  });
});

test('a business is rate limited, and sending off stops the call', async () => {
  await withWhatsApp(async () => {
    await workspace('shop-1', '111222333');
    const { key } = await newKey('shop-1');
    let limited = 0;
    for (let i = 0; i < 70; i++) if ((await send(key, {})).status === 429) limited++;
    assert.equal(limited, 10);
    resetPublicLimits();
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'false';
    assert.equal((await send(key)).status, 503);
  });
});

test('logs are bounded', () => {
  const list = Array.from({ length: MAX_LOG_ENTRIES }, (_, i) => i);
  const next = appendBounded(list, 999_999);
  assert.deepEqual([next.length, next[0], next.at(-1)], [MAX_LOG_ENTRIES, 1, 999_999]);
});

test('delivery updates are posted to the events address, signed, and each delivery is logged', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace('shop-1', '111222333');
    const secret = 'shared-secret';
    await changeCrm(brand, (crm) => ({ crm: { ...crm, events: { url: 'https://example.com/hook?token=hidden', secret: encrypt(secret, Buffer.from(CHANNEL_KEY, 'hex')) } }, extra: null }));
    const out = { id: 'wamid.1', direction: 'out' as const, contact: '919800000001', type: 'template', text: 'x', at: new Date().toISOString(), phoneNumberId: '111222333', status: 'sent' as const };
    const posts: Array<{ headers: Record<string, string>; body: string }> = [];
    await notifyStatuses({ messages: [out] }, { messages: [{ ...out, status: 'delivered' }] }, Date.now(), async (request) => {
      posts.push({ headers: request.headers, body: request.body as string });
      return { status: 200, contentType: 'text/plain', text: '', truncated: false };
    });
    assert.equal(posts.length, 1);
    assert.equal(JSON.parse(posts[0]!.body).event, 'message.delivered');
    assert.equal(posts[0]!.headers['X-Social-Signature'], `sha256=${createHmac('sha256', secret).update(posts[0]!.body).digest('hex')}`);
    await notifyStatuses({ messages: [out] }, { messages: [{ ...out, status: 'read' }] }, Date.now(), async () => {
      throw new Error('boom');
    });
    await notifyStatuses({ messages: [out] }, { messages: [out] }, Date.now(), async () => {
      throw new Error('nothing changed, so nothing is posted');
    });
    const view = await developers('shop-1');
    assert.deepEqual(view.deliveries.map((d: any) => [d.event, d.ok, d.code ?? null]), [['message.read', false, null], ['message.delivered', true, 200]]);
    assert.equal(JSON.stringify(view.deliveries).includes('hidden'), false);
  });
});

test('the public address is routed for POST only', () => {
  assert.equal(matchRoute('POST', '/api/public/v1/messages/send').kind, 'ok');
  assert.equal(matchRoute('GET', '/api/public/v1/messages/send').kind, 'method-not-allowed');
});
