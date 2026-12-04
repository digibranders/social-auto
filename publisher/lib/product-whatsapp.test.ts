import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { GET as whatsappGet, POST as whatsappPost } from '../api/_v1/whatsapp.ts';
import { POST as workspacesPost } from '../api/_v1/workspaces.ts';
import { call, CHANNEL_KEY, OTHER_KEY, withProducts } from '../dev/product-test-kit.ts';
import { encrypt } from './crypto.ts';
import { loadWhatsApp, saveWhatsAppNumbers } from './store.ts';
import { keepSent } from './whatsapp-keep.ts';
import { TOKEN_EXPIRED_MESSAGE } from './whatsapp.ts';

const act = { 'x-social-actor': 'user_42' };
const ENV = ['EDIT_SECRET', 'SOCIAL_PUBLISHING_ENABLED', 'WHATSAPP_DAILY_CAP', 'FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET', 'WHATSAPP_APP_SECRET', 'WHATSAPP_SIGNUP_CONFIG_ID', 'WHATSAPP_GRAPH_URL'] as const;

async function withWhatsApp(run: () => Promise<void>): Promise<void> {
  await withProducts(async () => {
    const before = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
    process.env['EDIT_SECRET'] = 'edit-secret';
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
    delete process.env['WHATSAPP_DAILY_CAP'];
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

async function workspace(externalId: string): Promise<string> {
  const made = await call(workspacesPost, '/api/v1/workspaces', { json: { externalId, name: externalId } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  return String((made.body['workspace'] as { id: string }).id);
}

const give = async (entries: Array<{ brand: string; phoneNumberId: string }>): Promise<void> => {
  await saveWhatsAppNumbers({ numbers: entries.map((e) => ({ ...e, wabaId: '999000111', token: encrypt('TOKEN', Buffer.from(CHANNEL_KEY, 'hex')) })) }, null);
};
const post = (json: Record<string, unknown>, headers: Record<string, string> = act, key?: string) => call(whatsappPost, '/api/v1/whatsapp', { json, headers, ...(key ? { key } : {}) });
const get = (query: string, key?: string) => call(whatsappGet, `/api/v1/whatsapp?${query}`, key ? { key } : {});

let sentTo: Array<{ url: string; body: any }> = [];
const fakeMeta = () =>
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    sentTo.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    return Response.json({ messages: [{ id: `wamid.out-${sentTo.length}` }] });
  });

test('the WhatsApp endpoint needs the product key, an externalId and a workspace the product owns', async () => {
  await withWhatsApp(async () => {
    await workspace('shop-1');
    assert.equal((await get('externalId=shop-1', 'wrong-key-wrong-key-wrong-key-00')).status, 401);
    assert.equal((await get('')).status, 400);
    assert.equal((await get('externalId=nobody')).status, 404);
    assert.equal((await get('externalId=shop-1', OTHER_KEY)).status, 404, 'another product cannot see her');
    assert.equal((await post({ externalId: 'shop-1', action: 'addGroup', name: 'x' }, {})).body['code'], 'ACTOR_REQUIRED');
    assert.equal((await post({ externalId: 'shop-1', action: 'explode' })).status, 400);
    assert.equal((await get('externalId=shop-1&view=nonsense')).status, 400);
  });
});

test('before a number is connected the overview says so, and anything that needs the number is refused with WHATSAPP_NOT_CONNECTED', async () => {
  await withWhatsApp(async () => {
    await workspace('shop-1');
    const overview = await get('externalId=shop-1');
    assert.equal(overview.status, 200, JSON.stringify(overview.body));
    assert.equal(overview.body['connected'], false);
    assert.deepEqual(overview.body['contacts'], []);
    const refused = await post({ externalId: 'shop-1', action: 'syncTemplates' });
    assert.deepEqual([refused.status, refused.body['code']], [409, 'WHATSAPP_NOT_CONNECTED']);
  });
});

test('a customer manages her contacts, groups and templates, and sees only her own', async () => {
  await withWhatsApp(async () => {
    const one = await workspace('shop-1');
    const two = await workspace('shop-2');
    await give([{ brand: one, phoneNumberId: '111222333' }, { brand: two, phoneNumberId: '444555666' }]);
    assert.equal((await post({ externalId: 'shop-1', action: 'addGroup', name: 'vip' })).status, 200);
    const imported = await post({ externalId: 'shop-1', action: 'importContacts', text: '919800000001, Asha\n919800000002, Ravi', group: 'vip', optIn: 'yes' });
    assert.deepEqual([imported.body['added'], imported.body['skipped']], [2, 0]);
    const made = await post({ externalId: 'shop-1', action: 'createTemplate', name: 'spring_offer', body: 'Hi {{1}}, the offer ends {{2}}.', examples: ['Asha', 'Friday'] });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const mine = await get('externalId=shop-1');
    assert.equal(mine.body['connected'], true);
    assert.equal((mine.body['contacts'] as unknown[]).length, 2);
    assert.equal((mine.body['templates'] as unknown[]).length, 1);
    const hers = await get('externalId=shop-2');
    assert.deepEqual([(hers.body['contacts'] as unknown[]).length, (hers.body['templates'] as unknown[]).length], [0, 0], 'the other customer sees nothing of hers');
    const link = await post({ externalId: 'shop-1', action: 'createLink', name: 'Spring poster', phone: '919800000009' });
    assert.equal(link.status, 200, JSON.stringify(link.body));
    const withLink = (await get('externalId=shop-1')).body['links'] as Array<{ id: string; address: string; qr: { svg: string; png: string } }>;
    assert.equal(withLink.length, 1);
    assert.match(withLink[0]?.address ?? '', /^https:\/\/social\.example\.test\/api\/whatsapp-link\?b=.+&l=.+$/);
    assert.match(withLink[0]?.qr.png ?? '', /\/api\/whatsapp-qr\?b=.+&l=.+&format=png$/);
    assert.deepEqual((await get('externalId=shop-2')).body['links'], [], 'her links are not another customer\'s');
    // A brand named in the body is ignored: the workspace decides whose data this is.
    const sneaky = await post({ externalId: 'shop-2', action: 'addGroup', name: 'mine-now', brand: one });
    assert.equal(sneaky.status, 200);
    assert.equal(JSON.stringify((await get('externalId=shop-1')).body).includes('mine-now'), false);
    assert.equal(JSON.stringify((await get('externalId=shop-2')).body).includes('mine-now'), true);
    // Nothing secret or about anyone else is in the answer.
    const text = JSON.stringify(mine.body);
    assert.doesNotMatch(text, /TOKEN|shop-2|444555666|enrollments|secret/i);
  });
});

test('sending waits for the publishing switch, and a reply goes out only inside the 24 hour window', async () => {
  await withWhatsApp(async () => {
    const one = await workspace('shop-1');
    await give([{ brand: one, phoneNumberId: '111222333' }]);
    const inbound = { id: 'in-1', direction: 'in' as const, contact: '919800000001', contactName: 'Asha', type: 'text' as const, text: 'Hello', at: new Date().toISOString(), phoneNumberId: '111222333' };
    await keepSent(inbound);
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'false';
    const off = await post({ externalId: 'shop-1', action: 'reply', to: '919800000001', text: 'Hi there' });
    assert.deepEqual([off.status, off.body['code']], [503, 'PUBLISHING_OFF']);
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
    sentTo = [];
    const meta = fakeMeta();
    try {
      const sent = await post({ externalId: 'shop-1', action: 'reply', to: '919800000001', text: 'Hi there' });
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      assert.equal(sentTo.length, 1);
      assert.equal(sentTo[0]?.body.to, '919800000001');
      const closed = await post({ externalId: 'shop-1', action: 'reply', to: '919855555555', text: 'Hello?' });
      assert.deepEqual([closed.status, closed.body['code']], [409, 'WHATSAPP_WINDOW_CLOSED']);
      assert.equal(sentTo.length, 1, 'nothing was sent to someone who never wrote');
    } finally {
      meta.mock.restore();
    }
    const chats = await get('externalId=shop-1&view=chats');
    assert.equal(chats.status, 200);
    assert.equal((chats.body['conversations'] as Array<{ contact: string }>)[0]?.contact, '919800000001');
    assert.doesNotMatch(JSON.stringify(chats.body), /clients|unassigned|brand/i, 'no list of other customers');
    const one1 = await get('externalId=shop-1&view=chat&contact=919800000001');
    assert.equal((one1.body['messages'] as unknown[]).length >= 2, true);
    assert.equal((await get('externalId=shop-1&view=chat&contact=abc')).status, 400);
    assert.equal((await loadWhatsApp()).file.messages.some((m) => m.direction === 'out' && m.text === 'Hi there'), true);
  });
});

test('a campaign stops at the daily limit with WHATSAPP_DAILY_LIMIT, and an expired token says WHATSAPP_TOKEN_EXPIRED', async () => {
  await withWhatsApp(async () => {
    const one = await workspace('shop-1');
    await give([{ brand: one, phoneNumberId: '111222333' }]);
    await post({ externalId: 'shop-1', action: 'addGroup', name: 'all' });
    await post({ externalId: 'shop-1', action: 'importContacts', text: '919800000001\n919800000002\n919800000003', group: 'all', optIn: 'yes' });
    const meta = fakeMeta();
    try {
      const template = await post({ externalId: 'shop-1', action: 'createTemplate', name: 'spring_offer', body: 'Hi {{1}}.', examples: ['Asha'] });
      const id = String(template.body['id']);
      // The template must be approved before a campaign can go out: Meta says so in the next read.
      meta.mock.restore();
      const approved = mock.method(globalThis, 'fetch', async (input: string | URL | Request) => (String(input).includes('/message_templates') ? Response.json({ data: [{ name: 'spring_offer', language: 'en', status: 'APPROVED' }] }) : Response.json({ id: 't1', status: 'PENDING', messages: [{ id: 'wamid.x' }] })));
      try {
        await post({ externalId: 'shop-1', action: 'submitTemplate', id });
        await post({ externalId: 'shop-1', action: 'syncTemplates' });
      } finally {
        approved.mock.restore();
      }
      const campaign = await post({ externalId: 'shop-1', action: 'createCampaign', name: 'Spring', templateId: id, group: 'all', params: ['{name}'] });
      process.env['WHATSAPP_DAILY_CAP'] = '2';
      const sender = mock.method(globalThis, 'fetch', async () => Response.json({ messages: [{ id: 'wamid.s' }] }));
      try {
        const first = await post({ externalId: 'shop-1', action: 'sendCampaign', id: campaign.body['id'] });
        assert.deepEqual([first.status, first.body['sent'], first.body['remaining']], [200, 2, 1]);
        const second = await post({ externalId: 'shop-1', action: 'sendCampaign', id: campaign.body['id'] });
        assert.deepEqual([second.status, second.body['code']], [429, 'WHATSAPP_DAILY_LIMIT']);
        assert.equal(((await get('externalId=shop-1')).body['usage'] as { sentToday: number; cap: number }).cap, 2);
      } finally {
        sender.mock.restore();
      }
      process.env['WHATSAPP_DAILY_CAP'] = '10';
      const expired = mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'Session has expired', code: 190 } }, { status: 401 }));
      try {
        const refused = await post({ externalId: 'shop-1', action: 'sendCampaign', id: campaign.body['id'] });
        assert.deepEqual([refused.status, refused.body['code'], refused.body['error']], [409, 'WHATSAPP_TOKEN_EXPIRED', TOKEN_EXPIRED_MESSAGE]);
      } finally {
        expired.mock.restore();
      }
    } finally {
      meta.mock.restore();
    }
  });
});

test('connecting her number: the popup values are checked, the code is swapped for a token, our app is attached, and only then is the number saved', async () => {
  await withWhatsApp(async () => {
    await workspace('shop-1');
    process.env['FACEBOOK_APP_ID'] = '1094196823444051';
    process.env['FACEBOOK_APP_SECRET'] = 'app-secret';
    process.env['WHATSAPP_SIGNUP_CONFIG_ID'] = '555666777888';
    const settings = await get('externalId=shop-1&view=signup');
    assert.deepEqual(settings.body, { appId: '1094196823444051', configId: '555666777888', graphVersion: 'v23.0' });
    const good = { externalId: 'shop-1', action: 'connect', code: 'AQBxyz1234567890', phoneNumberId: '123123123', wabaId: '321321321' };
    assert.equal((await post({ ...good, code: 'x' })).status, 400);
    assert.equal((await post({ ...good, phoneNumberId: 'abc' })).status, 400);
    assert.equal((await post({ ...good, pin: '12' })).status, 400);
    assert.equal((await post(good, {})).body['code'], 'ACTOR_REQUIRED');
    sentTo = [];
    const meta = mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      sentTo.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.includes('/oauth/access_token')) return Response.json({ access_token: 'CUSTOMER-TOKEN' });
      return Response.json({ success: true });
    });
    try {
      const connected = await post({ ...good, pin: '123456' });
      assert.deepEqual([connected.status, connected.body['connected']], [200, true], JSON.stringify(connected.body));
    } finally {
      meta.mock.restore();
    }
    assert.match(sentTo[0]?.url ?? '', /oauth\/access_token\?client_id=1094196823444051&client_secret=app-secret&code=AQBxyz1234567890/);
    assert.match(sentTo[1]?.url ?? '', /\/321321321\/subscribed_apps$/);
    assert.match(sentTo[2]?.url ?? '', /\/123123123\/register$/);
    assert.deepEqual(sentTo[2]?.body, { messaging_product: 'whatsapp', pin: '123456' });
    const overview = await get('externalId=shop-1');
    assert.equal(overview.body['connected'], true);
    assert.doesNotMatch(JSON.stringify(overview.body), /CUSTOMER-TOKEN|app-secret/);
    const gone = await post({ externalId: 'shop-1', action: 'disconnect' });
    assert.deepEqual([gone.status, gone.body['connected']], [200, false]);
    assert.equal((await get('externalId=shop-1')).body['connected'], false);
  });
});

test('connecting is refused when it is not set up on the server, and a failure at Meta is a plain WHATSAPP_CONNECT_FAILED with no secret in it', async () => {
  await withWhatsApp(async () => {
    await workspace('shop-1');
    const good = { externalId: 'shop-1', action: 'connect', code: 'AQBxyz1234567890', phoneNumberId: '123123123', wabaId: '321321321' };
    assert.equal((await post(good)).status, 503);
    assert.equal((await get('externalId=shop-1&view=signup')).status, 503);
    process.env['FACEBOOK_APP_ID'] = '1094196823444051';
    process.env['FACEBOOK_APP_SECRET'] = 'app-secret';
    process.env['WHATSAPP_SIGNUP_CONFIG_ID'] = '555666777888';
    const meta = mock.method(globalThis, 'fetch', async () => Response.json({ error: { message: 'Invalid verification code app-secret', code: 100 } }, { status: 400 }));
    try {
      const failed = await post(good);
      assert.deepEqual([failed.status, failed.body['code']], [502, 'WHATSAPP_CONNECT_FAILED']);
      assert.equal(JSON.stringify(failed.body).includes('app-secret'), false);
    } finally {
      meta.mock.restore();
    }
    assert.equal((await get('externalId=shop-1')).body['connected'], false, 'nothing was saved');
  });
});
