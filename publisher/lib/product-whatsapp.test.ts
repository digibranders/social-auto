import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { changeCrm } from '../api/_crm/change-crm.ts';
import { GET as follow } from '../api/_public/whatsapp-click.ts';
import { GET as whatsappGet, POST as whatsappPost } from '../api/_v1/whatsapp.ts';
import { POST as workspacesPost } from '../api/_v1/workspaces.ts';
import { call, CHANNEL_KEY, KEY, OTHER_KEY, withProducts } from '../dev/product-test-kit.ts';
import { encrypt } from './crypto.ts';
import { loadWhatsApp, loadWhatsAppNumbers, saveWhatsApp, saveWhatsAppNumbers } from './store.ts';
import { setTemplateStatus } from './whatsapp-crm.ts';
import { keepSent } from './whatsapp-keep.ts';
import { applyEvents, parseWhatsAppWebhook, TOKEN_EXPIRED_MESSAGE } from './whatsapp.ts';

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

test('connecting a number with no PIN typed: a number Meta has not connected yet is registered with a PIN made here and kept encrypted; a connected number is not registered', async () => {
  await withWhatsApp(async () => {
    await workspace('shop-1');
    process.env['FACEBOOK_APP_ID'] = '1094196823444051';
    process.env['FACEBOOK_APP_SECRET'] = 'app-secret';
    process.env['WHATSAPP_SIGNUP_CONFIG_ID'] = '555666777888';
    const good = { externalId: 'shop-1', action: 'connect', code: 'AQBxyz1234567890', phoneNumberId: '123123123', wabaId: '321321321' };
    for (const [status, registered] of [['PENDING', true], ['CONNECTED', false]] as const) {
      sentTo = [];
      const meta = mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        sentTo.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
        if (url.includes('/oauth/access_token')) return Response.json({ access_token: 'CUSTOMER-TOKEN' });
        if (url.includes('?fields=status')) return Response.json({ id: '123123123', status });
        return Response.json({ success: true });
      });
      try {
        const connected = await post(good);
        assert.deepEqual([connected.status, connected.body['connected']], [200, true], JSON.stringify(connected.body));
      } finally {
        meta.mock.restore();
      }
      const register = sentTo.find((c) => /\/123123123\/register$/.test(c.url));
      assert.equal(register !== undefined, registered, `status ${status}`);
      if (register) {
        assert.match(String((register.body as { pin?: string }).pin), /^\d{6}$/);
        const stored = (await loadWhatsAppNumbers()).file.numbers[0];
        assert.ok(stored?.pin && stored.pin !== (register.body as { pin?: string }).pin, 'the PIN is kept encrypted');
      }
      await post({ externalId: 'shop-1', action: 'disconnect' });
    }
  });
});

test('connecting a WhatsApp Business app number asks Meta for the shared chat history once, registers nothing, and a refusal by Meta does not undo the connection', async () => {
  await withWhatsApp(async () => {
    await workspace('shop-1');
    process.env['FACEBOOK_APP_ID'] = '1094196823444051';
    process.env['FACEBOOK_APP_SECRET'] = 'app-secret';
    process.env['WHATSAPP_SIGNUP_CONFIG_ID'] = '555666777888';
    const good = { externalId: 'shop-1', action: 'connect', code: 'AQBxyz1234567890', phoneNumberId: '123123123', wabaId: '321321321' };
    for (const refused of [false, true]) {
      sentTo = [];
      const meta = mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        sentTo.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
        if (url.includes('/oauth/access_token')) return Response.json({ access_token: 'CUSTOMER-TOKEN' });
        if (url.includes('?fields=status')) return Response.json({ id: '123123123', status: 'CONNECTED', is_on_biz_app: true });
        if (url.endsWith('/smb_app_data') && refused) return Response.json({ error: { message: 'too late', code: 100 } }, { status: 400 });
        return Response.json({ success: true });
      });
      try {
        const connected = await post(good);
        assert.deepEqual([connected.status, connected.body['connected'], connected.body['historyRequested']], [200, true, !refused], JSON.stringify(connected.body));
      } finally {
        meta.mock.restore();
      }
      assert.equal(sentTo.some((c) => /\/register$/.test(c.url)), false, 'a connected Business app number is not registered');
      const sync = sentTo.filter((c) => c.url.endsWith('/123123123/smb_app_data'));
      assert.equal(sync.length, 1);
      assert.deepEqual(sync[0]?.body, { messaging_product: 'whatsapp', sync_type: 'history' });
      await post({ externalId: 'shop-1', action: 'disconnect' });
    }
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

test('a customer draws a visual flow: create, save, check, publish and take it down, and only she sees it', async () => {
  await withWhatsApp(async () => {
    const one = await workspace('shop-1');
    const two = await workspace('shop-2');
    await give([{ brand: one, phoneNumberId: '111222333' }, { brand: two, phoneNumberId: '444555666' }]);
    const made = await post({ externalId: 'shop-1', action: 'createFlowGraph', name: 'Menu' });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const id = String(made.body['id']);
    const nodes = [{ id: 'start', type: 'start', x: 80, y: 200, config: {} }, { id: 'sendText-1', type: 'sendText', x: 360, y: 200, config: { text: '' } }];
    const edges = [{ from: 'start', fromPort: 'next', to: 'sendText-1' }];
    const draft = { externalId: 'shop-1', action: 'saveFlowGraph', id, name: 'Menu', trigger: { type: 'keywords', keywords: ['menu'] }, nodes, edges };
    assert.equal((await post(draft)).status, 200);

    const checked = await post({ externalId: 'shop-1', action: 'validateFlowGraph', id });
    assert.equal(checked.status, 200);
    assert.equal((checked.body['problems'] as string[]).length > 0, true, 'an empty message is a problem');
    assert.deepEqual(checked.body['nodes'], ['sendText-1']);
    const early = await post({ externalId: 'shop-1', action: 'publishFlowGraph', id });
    assert.deepEqual([early.status, early.body['code']], [409, 'CONFLICT']);
    assert.deepEqual(early.body['problems'], checked.body['problems'], 'the reasons come back with the refusal');

    await post({ ...draft, nodes: [nodes[0], { ...nodes[1], config: { text: 'Here is our menu.' } }] });
    assert.equal((await post({ externalId: 'shop-1', action: 'publishFlowGraph', id })).status, 200);
    const mine = await get('externalId=shop-1');
    const flows = mine.body['flowGraphs'] as Array<{ id: string; status: string }>;
    assert.deepEqual(flows.map((f) => [f.id, f.status]), [[id, 'active']]);
    assert.deepEqual(mine.body['flowSessions'], {});
    assert.deepEqual((await get('externalId=shop-2')).body['flowGraphs'] ?? [], []);
    assert.equal((await post({ externalId: 'shop-2', action: 'deleteFlowGraph', id })).status, 404, 'another customer cannot touch it');

    const locked = await post(draft);
    assert.equal(locked.status, 409, 'a live flow is not changed');
    assert.equal((await post({ externalId: 'shop-1', action: 'unpublishFlowGraph', id })).status, 200);
    const second = String((await post({ externalId: 'shop-1', action: 'createFlowGraph', name: 'Offers' })).body['id']);
    assert.equal((await post({ externalId: 'shop-1', action: 'reorderFlowGraphs', ids: [second, id] })).status, 200);
    assert.equal((await post({ externalId: 'shop-1', action: 'deleteFlowGraph', id: second })).status, 200);
    assert.equal(((await get('externalId=shop-1')).body['flowGraphs'] as unknown[]).length, 1);
  });
});

test('a visual flow goes live only while sending is switched on', async () => {
  await withWhatsApp(async () => {
    const one = await workspace('shop-1');
    await give([{ brand: one, phoneNumberId: '111222333' }]);
    const id = String((await post({ externalId: 'shop-1', action: 'createFlowGraph', name: 'Menu' })).body['id']);
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'false';
    const refused = await post({ externalId: 'shop-1', action: 'publishFlowGraph', id });
    assert.deepEqual([refused.status, refused.body['code']], [503, 'PUBLISHING_OFF']);
    assert.equal((await post({ externalId: 'shop-1', action: 'unpublishFlowGraph', id })).status, 200, 'taking one down is always allowed');
  });
});

test('a customer saves and removes her own quick replies', async () => {
  await withWhatsApp(async () => {
    const one = await workspace('shop-1');
    const two = await workspace('shop-2');
    await give([{ brand: one, phoneNumberId: '111222333' }, { brand: two, phoneNumberId: '444555666' }]);
    const saved = await post({ externalId: 'shop-1', action: 'saveReply', title: 'Hours', text: 'We are open 10 to 7.' });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const id = (saved.body['reply'] as { id: string }).id;
    const titles = async (who: string) => ((await get(`externalId=${who}&view=chats`)).body['quickReplies'] as Array<{ title: string }>).map((r) => r.title);
    assert.deepEqual(await titles('shop-1'), ['Hours']);
    assert.deepEqual(await titles('shop-2'), []);
    assert.equal((await post({ externalId: 'shop-1', action: 'saveReply', title: '', text: '' })).status, 400);
    assert.equal((await post({ externalId: 'shop-1', action: 'deleteReply', id })).status, 200);
    assert.deepEqual(await titles('shop-1'), []);
  });
});

test('a customer sees who a campaign went to, how each message did and who wrote back, and only her own', async () => {
  await withWhatsApp(async () => {
    const one = await workspace('shop-1');
    const two = await workspace('shop-2');
    await give([{ brand: one, phoneNumberId: '111222333' }, { brand: two, phoneNumberId: '444555666' }]);
    await post({ externalId: 'shop-1', action: 'addGroup', name: 'all' });
    await post({ externalId: 'shop-1', action: 'importContacts', text: '919800000001, Asha\n919800000002, Ravi', group: 'all', optIn: 'yes' });
    const approved = mock.method(globalThis, 'fetch', async (input: string | URL | Request) => (String(input).includes('/message_templates') ? Response.json({ data: [{ name: 'offer', language: 'en', status: 'APPROVED' }] }) : Response.json({ status: 'PENDING' })));
    let id = '';
    try {
      id = String((await post({ externalId: 'shop-1', action: 'createTemplate', name: 'offer', body: 'An offer.', language: 'en', examples: [] })).body['id']);
      await post({ externalId: 'shop-1', action: 'submitTemplate', id });
      await post({ externalId: 'shop-1', action: 'syncTemplates' });
    } finally {
      approved.mock.restore();
    }
    const campaign = String((await post({ externalId: 'shop-1', action: 'createCampaign', name: 'Spring', templateId: id, group: 'all', params: [] })).body['id']);
    const empty = await get(`externalId=shop-1&view=campaign&id=${campaign}`);
    assert.deepEqual([empty.status, empty.body['recipients']], [200, []]);
    const meta = mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      const to = (JSON.parse(String(init?.body)) as { to: string }).to;
      return to === '919800000002' ? Response.json({ error: { code: 131026, message: 'undeliverable' } }, { status: 400 }) : Response.json({ messages: [{ id: 'wamid.one' }] });
    });
    const quiet = mock.method(console, 'error', () => {});
    try {
      await post({ externalId: 'shop-1', action: 'sendCampaign', id: campaign });
    } finally {
      meta.mock.restore();
      quiet.mock.restore();
    }
    await keepSent({ id: 'in-1', direction: 'in', contact: '919800000001', type: 'text', text: 'Yes please', at: new Date(Date.now() + 1000).toISOString(), phoneNumberId: '111222333' });
    const mine = await get(`externalId=shop-1&view=campaign&id=${campaign}`);
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    assert.deepEqual(mine.body['recipients'], [
      { phone: '919800000001', name: 'Asha', status: 'sent', replied: true, error: null, code: null, clicked: false },
      { phone: '919800000002', name: 'Ravi', status: 'failed', replied: false, error: 'Meta did not accept this one', code: 131026, clicked: false },
    ]);
    assert.equal(mine.body['clickedTracked'], false, 'this template has no buttons, so a tap cannot happen');
    assert.equal((await get(`externalId=shop-2&view=campaign&id=${campaign}`)).status, 404, 'another customer cannot see it');
    assert.equal((await get('externalId=shop-1&view=campaign&id=nope')).status, 404);
  });
});

/** Makes a template that Meta has approved for a customer and answers its id. */
async function approvedTemplate(externalId: string, name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const approved = mock.method(globalThis, 'fetch', async (input: string | URL | Request) => (String(input).includes('/message_templates') ? Response.json({ data: [{ name, language: 'en', status: 'APPROVED' }] }) : Response.json({ status: 'PENDING' })));
  try {
    const id = String((await post({ externalId, action: 'createTemplate', name, body: 'Hi {{1}}.', language: 'en', examples: ['Asha'], ...extra })).body['id']);
    await post({ externalId, action: 'submitTemplate', id });
    await post({ externalId, action: 'syncTemplates' });
    return id;
  } finally {
    approved.mock.restore();
  }
}

test('the overview describes each campaign for the app: its times, counts, rules, how many numbers it was given and how many people it targets now', async () => {
  await withWhatsApp(async () => {
    const one = await workspace('shop-1');
    await give([{ brand: one, phoneNumberId: '111222333' }]);
    await post({ externalId: 'shop-1', action: 'importContacts', text: '919800000001, Asha\n919800000002, Ravi\n919800000003, Meera', group: 'all', optIn: 'yes' });
    await post({ externalId: 'shop-1', action: 'addContact', phone: '919800000004', name: 'Maybe', groups: ['all'], optIn: 'unknown' });
    await post({ externalId: 'shop-1', action: 'addContact', phone: '919800000005', name: 'Never', groups: ['all'], optIn: 'no' });
    const template = await approvedTemplate('shop-1', 'offer');
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    const byGroup = await post({ externalId: 'shop-1', action: 'createCampaign', name: 'Group', templateId: template, group: 'all', params: ['$first_name'], fallbacks: { first_name: 'friend' }, scheduledAt: soon });
    assert.equal(byGroup.status, 200, JSON.stringify(byGroup.body));
    const open = await post({ externalId: 'shop-1', action: 'createCampaign', name: 'Open', templateId: template, group: 'all', params: ['x'], optedInOnly: false });
    const typed = await post({ externalId: 'shop-1', action: 'createCampaign', name: 'Typed', templateId: template, phones: ['919800000001', '919800000009'], group: 'ignored', params: ['x'] });
    assert.equal(typed.status, 200, JSON.stringify(typed.body));
    const campaigns = (await get('externalId=shop-1')).body['campaigns'] as Array<Record<string, unknown>>;
    assert.deepEqual(campaigns.map((c) => [c['name'], c['group'], c['optedInOnly'], c['phoneCount'], c['contactCount']]), [['Group', 'all', true, 0, 3], ['Open', 'all', false, 0, 4], ['Typed', null, true, 2, 2]]);
    const first = campaigns[0] as Record<string, unknown>;
    assert.deepEqual([first['id'], first['status'], first['sent'], first['failed'], first['skipped'], first['scheduledAt'], first['fallbacks']], [byGroup.body['id'], 'draft', 0, 0, 0, soon, { first_name: 'friend' }]);
    assert.ok(!Number.isNaN(Date.parse(String(first['createdAt']))), 'createdAt is a date');
    assert.equal('phones' in (campaigns[2] as Record<string, unknown>), false, 'the numbers themselves are not listed, only counted');
    assert.equal(open.status, 200);
    assert.equal((await post({ externalId: 'shop-1', action: 'createCampaign', name: 'Bad', templateId: template, phones: ['12'], params: ['x'] })).status, 400);
  });
});

test('a customer puts numbers into a group by the product API, and sees a tap on a quick-reply button of a campaign', async () => {
  await withWhatsApp(async () => {
    const one = await workspace('shop-1');
    const two = await workspace('shop-2');
    await give([{ brand: one, phoneNumberId: '111222333' }, { brand: two, phoneNumberId: '444555666' }]);
    await post({ externalId: 'shop-1', action: 'importContacts', text: '919800000001, Asha\n919800000002, Ravi', optIn: 'yes' });
    const grouped = await post({ externalId: 'shop-1', action: 'addContactsToGroup', group: 'Winter', phones: ['919800000001', '919800000002', '919800000077'] });
    assert.deepEqual([grouped.status, grouped.body['added'], grouped.body['skipped']], [200, 2, 1]);
    assert.deepEqual((await get('externalId=shop-1')).body['groups'], ['Winter']);
    assert.deepEqual((await get('externalId=shop-2')).body['groups'], [], 'another customer is untouched');
    assert.equal((await post({ externalId: 'shop-1', action: 'addContactsToGroup', group: 'Winter', phones: [] })).status, 400);
    assert.equal((await post({ externalId: 'shop-1', action: 'addContactsToGroup', group: 'bad/name', phones: ['919800000001'] })).status, 400);

    const template = await approvedTemplate('shop-1', 'offer_buttons', { buttons: ['Yes please', 'No thanks'] });
    const campaign = String((await post({ externalId: 'shop-1', action: 'createCampaign', name: 'Taps', templateId: template, group: 'Winter', params: ['$first_name'] })).body['id']);
    let n = 0;
    const meta = mock.method(globalThis, 'fetch', async () => Response.json({ messages: [{ id: `wamid.tap-${++n}` }] }));
    try {
      await post({ externalId: 'shop-1', action: 'sendCampaign', id: campaign });
    } finally {
      meta.mock.restore();
    }
    const at = new Date(Date.now() + 1000).toISOString();
    await keepSent({ id: 'in-tap', direction: 'in', contact: '919800000001', type: 'button', text: 'Yes please', at, phoneNumberId: '111222333', replyTo: 'wamid.tap-1' });
    await keepSent({ id: 'in-other', direction: 'in', contact: '919800000002', type: 'button', text: 'Yes please', at, phoneNumberId: '111222333', replyTo: 'wamid.someone-elses' });
    await keepSent({ id: 'in-text', direction: 'in', contact: '919800000002', type: 'text', text: 'Yes please', at, phoneNumberId: '111222333', replyTo: 'wamid.tap-2' });
    const seen = await get(`externalId=shop-1&view=campaign&id=${campaign}`);
    assert.equal(seen.body['clickedTracked'], true);
    assert.deepEqual((seen.body['recipients'] as Array<Record<string, unknown>>).map((r) => [r['phone'], r['clicked'], r['replied'], r['error'], r['code']]), [['919800000001', true, true, null, null], ['919800000002', false, true, null, null]], 'only a button reply to one of this campaign\'s own messages counts');
  });
});

test('a message Meta took and later refused shows its reason and number from the delivery update', async () => {
  await withWhatsApp(async () => {
    const one = await workspace('shop-1');
    await give([{ brand: one, phoneNumberId: '111222333' }]);
    await post({ externalId: 'shop-1', action: 'importContacts', text: '919800000001, Asha', group: 'all', optIn: 'yes' });
    const template = await approvedTemplate('shop-1', 'offer');
    const campaign = String((await post({ externalId: 'shop-1', action: 'createCampaign', name: 'Later', templateId: template, group: 'all', params: ['x'] })).body['id']);
    const meta = mock.method(globalThis, 'fetch', async () => Response.json({ messages: [{ id: 'wamid.later' }] }));
    try {
      await post({ externalId: 'shop-1', action: 'sendCampaign', id: campaign });
    } finally {
      meta.mock.restore();
    }
    const update = parseWhatsAppWebhook({ object: 'whatsapp_business_account', entry: [{ id: 'w', changes: [{ field: 'messages', value: { metadata: { phone_number_id: '111222333' }, statuses: [{ id: 'wamid.later', status: 'failed', timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: '919800000001', errors: [{ code: 131049, title: 'Not delivered to protect the experience' }] }] } }] }] }, Date.now());
    const current = await loadWhatsApp();
    await saveWhatsApp(applyEvents(current.file, update).file, current.etag);
    const seen = await get(`externalId=shop-1&view=campaign&id=${campaign}`);
    assert.deepEqual(seen.body['recipients'], [{ phone: '919800000001', name: 'Asha', status: 'failed', replied: false, error: 'Not delivered to protect the experience', code: 131049, clicked: false }]);
  });
});

test('the Google Sheets sign-in comes back to a registered address of the product, and an unregistered one is refused', async () => {
  await withWhatsApp(async () => {
    await workspace('shop-1');
    process.env['GOOGLE_CLIENT_ID'] = 'google-id';
    process.env['GOOGLE_CLIENT_SECRET'] = 'google-secret';
    try {
      const refused = await post({ externalId: 'shop-1', action: 'googleSheetsConnectUrl', returnUrl: 'https://evil.example/social' });
      assert.equal(refused.status, 400);
      assert.equal(refused.body['code'], 'RETURN_URL_NOT_REGISTERED');
      const made = await post({ externalId: 'shop-1', action: 'googleSheetsConnectUrl', returnUrl: 'https://app.example.test/social' });
      assert.equal(made.status, 200, JSON.stringify(made.body));
      assert.match(String(made.body['url']), /^https:\/\/accounts\.google\.com\//);
    } finally {
      delete process.env['GOOGLE_CLIENT_ID'];
      delete process.env['GOOGLE_CLIENT_SECRET'];
    }
  });
});

test('a customer can open the file of a message in her own conversations, and only hers', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace('shop-1');
    await workspace('shop-2');
    await give([{ brand, phoneNumberId: '111222333' }]);
    await keepSent({ id: 'wamid.photo', direction: 'in', contact: '919800000001', type: 'image', text: '[image]', at: new Date().toISOString(), phoneNumberId: '111222333', media: { id: '1001', mime: 'image/png' } });
    const meta = mock.method(globalThis, 'fetch', async (input: string | URL | Request) =>
      String(input).endsWith('/1001') ? Response.json({ url: 'https://lookaside.fbsbx.com/x', mime_type: 'image/png', file_size: 3 }) : new Response('PNG'),
    );
    try {
      const shown = await whatsappGet(new Request('https://social.example.test/api/v1/whatsapp?externalId=shop-1&view=media&id=wamid.photo', { headers: { authorization: `Bearer ${KEY}` } }));
      assert.equal(shown.status, 200);
      assert.equal(shown.headers.get('content-type'), 'image/png');
      assert.equal(await shown.text(), 'PNG');
      assert.equal((await get('externalId=shop-2&view=media&id=wamid.photo')).status, 404, 'not another customer of the product');
      assert.equal((await get('externalId=shop-1&view=media&id=wamid.nothing')).status, 404);
      assert.equal((await get('externalId=shop-1&view=media')).status, 400);
    } finally {
      meta.mock.restore();
    }
  });
});

test('a file WhatsApp no longer keeps is answered as gone, and a file that is too big as too big', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace('shop-1');
    await give([{ brand, phoneNumberId: '111222333' }]);
    await keepSent({ id: 'wamid.old', direction: 'in', contact: '919800000001', type: 'image', text: '[image]', at: new Date().toISOString(), phoneNumberId: '111222333', media: { id: '1001', mime: 'image/png' } });
    const meta = mock.method(globalThis, 'fetch', async () => Response.json({ error: { code: 100 } }, { status: 404 }));
    try {
      const gone = await get('externalId=shop-1&view=media&id=wamid.old');
      assert.equal(gone.status, 410);
      assert.match(String(gone.body['error']), /7 days/);
    } finally {
      meta.mock.restore();
    }
    const big = mock.method(globalThis, 'fetch', async () => Response.json({ url: 'https://lookaside.fbsbx.com/x', mime_type: 'image/png', file_size: 30 * 1024 * 1024 }));
    try {
      assert.equal((await get('externalId=shop-1&view=media&id=wamid.old')).status, 413);
    } finally {
      big.mock.restore();
    }
  });
});

test('a customer hands a conversation to a teammate with a note, and sends an approved template to a closed one', async () => {
  await withWhatsApp(async () => {
    const one = await workspace('shop-chat');
    await give([{ brand: one, phoneNumberId: '111222333' }]);
    const old = new Date(Date.now() - 48 * 3_600_000).toISOString();
    await keepSent({ id: 'in-old', direction: 'in', contact: '919800000001', type: 'text', text: 'Hi', at: old, phoneNumberId: '111222333' });
    const actor = { 'x-social-actor': `brandbasket:${'a'.repeat(32)}` };

    const assigned = await post({ externalId: 'shop-chat', action: 'assign', contact: '919800000001', assignee: 'b'.repeat(32), note: 'Wants a refund' }, actor);
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
    assert.equal((await post({ externalId: 'shop-chat', action: 'resolve', contact: '919800000001', note: 'Done' }, actor)).status, 200);
    const chats = await get('externalId=shop-chat&view=chats');
    const [chat] = chats.body['conversations'] as Array<{ assignee: string; status: string; events: Array<Record<string, unknown>> }>;
    assert.equal(chat?.assignee, 'b'.repeat(32));
    assert.equal(chat?.status, 'resolved');
    assert.deepEqual(chat?.events.map((e) => [e['type'], e['note']]), [['assigned', 'Wants a refund'], ['resolved', 'Done']]);

    await post({ externalId: 'shop-chat', action: 'importContacts', text: '919800000001, Asha Rao', optIn: 'yes' });
    const made = await post({ externalId: 'shop-chat', action: 'createTemplate', name: 'follow_up', body: 'Hi {{1}}, are you still there?', examples: ['Asha'], category: 'UTILITY' });
    const templateId = (made.body['template'] as { id: string } | undefined)?.id ?? (await get('externalId=shop-chat')).body['templates']?.[0 as never]?.['id'];
    const send = { externalId: 'shop-chat', action: 'sendTemplate', to: '919800000001', templateId, params: ['$first_name'] };
    const notYet = await post(send);
    assert.equal(notYet.status, 409, JSON.stringify(notYet.body));
    assert.match(String(notYet.body['error']), /approved/);

    await changeCrm(one, (crm) => ({ crm: setTemplateStatus(crm, String(templateId), 'approved'), extra: null }));
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'false';
    assert.equal((await post(send)).body['code'], 'PUBLISHING_OFF');
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
    sentTo = [];
    fakeMeta();
    try {
      const sent = await post(send);
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      assert.equal(sentTo[0]?.body.type, 'template');
      assert.equal(sentTo[0]?.body.template.components[0].parameters[0].text, 'Asha');
    } finally {
      mock.restoreAll();
    }
    const thread = await get('externalId=shop-chat&view=chat&contact=919800000001');
    assert.equal((thread.body['messages'] as Array<{ text: string }>).at(-1)?.text, '[template: follow_up] Hi Asha, are you still there?');
    assert.equal(((await get('externalId=shop-chat')).body['usage'] as { sentToday: number }).sentToday, 1);

    await post({ externalId: 'shop-chat', action: 'createTemplate', name: 'sale', body: 'Our sale is on.', category: 'MARKETING' });
    const sale = ((await get('externalId=shop-chat')).body['templates'] as Array<{ id: string; name: string }>).find((t) => t.name === 'sale')!.id;
    await changeCrm(one, (crm) => ({ crm: setTemplateStatus(crm, sale, 'approved'), extra: null }));
    const refused = await post({ externalId: 'shop-chat', action: 'sendTemplate', to: '919855555555', templateId: sale, params: [] });
    assert.equal(refused.status, 409);
    assert.match(String(refused.body['error']), /agreed/);
    assert.equal((await post({ externalId: 'shop-chat', action: 'sendTemplate', to: '919800000001', templateId: 'nope', params: [] })).status, 404);
  });
});

test('sequences carry how many joined, the settings in force and a view of one sequence', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace('shop-seq');
    await give([{ brand, phoneNumberId: '111222333' }]);
    assert.equal((await post({ externalId: 'shop-seq', action: 'addGroup', name: 'new' })).status, 200);
    await post({ externalId: 'shop-seq', action: 'addContact', phone: '919800000001', groups: ['new'], optIn: 'yes' });
    const template = (await post({ externalId: 'shop-seq', action: 'createTemplate', name: 'hello', body: 'Hi there, welcome.', examples: [] })).body['id'] as string;
    await changeCrm(brand, (crm) => ({ crm: setTemplateStatus(crm, template, 'approved'), extra: null }));
    const made = (await post({ externalId: 'shop-seq', action: 'createSequence', name: 'S', group: 'new', stopOnReply: true, steps: [{ delayMinutes: 30, templateId: template, params: [] }] })).body['id'] as string;
    assert.equal((await post({ externalId: 'shop-seq', action: 'setSequenceEnabled', id: made, enabled: true })).status, 200);
    assert.equal((await post({ externalId: 'shop-seq', action: 'setWhatsappSettings', timezone: 'Europe/London' })).status, 200);
    const overview = (await get('externalId=shop-seq')).body;
    const [sequence] = overview['sequences'] as Array<Record<string, unknown>>;
    assert.deepEqual([sequence?.['enrolled'], sequence?.['stopOnReply'], sequence?.['phoneCount']], [1, true, 0]);
    assert.deepEqual(overview['settings'], { timezone: 'Europe/London', optOutWords: ['stop', 'unsubscribe', 'opt out', 'optout', 'stop promotions'] });
    assert.equal('sequenceLog' in overview, false);
    const report = await get(`externalId=shop-seq&view=sequence&id=${made}`);
    assert.deepEqual([report.status, report.body['enrolled'], report.body['active']], [200, 1, 1]);
    assert.equal((await get('externalId=shop-seq&view=sequence&id=nope')).status, 404);
  });
});

test('the inbox through the product API: a file, a read mark, settings, and the bot helper', async () => {
  await withWhatsApp(async () => {
    const one = await workspace('shop-1');
    await give([{ brand: one, phoneNumberId: '111222333' }]);
    await keepSent({ id: 'in-1', direction: 'in', contact: '919800000001', type: 'text', text: 'Hello', at: new Date().toISOString(), phoneNumberId: '111222333' });
    process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
    assert.equal((await post({ externalId: 'shop-1', action: 'markRead', contact: '919800000001' })).status, 200);
    assert.equal((await post({ externalId: 'shop-1', action: 'setInboxSettings', pauseBot: false })).status, 200);
    const meta = mock.method(globalThis, 'fetch', async (url: string | URL) => Response.json(String(url).endsWith('/media') ? { id: '700000000009' } : { messages: [{ id: 'wamid.file' }] }));
    try {
      const form = new FormData();
      for (const [name, value] of [['externalId', 'shop-1'], ['action', 'sendFile'], ['to', '919800000001'], ['caption', 'Menu']] as const) form.set(name, value);
      form.set('file', new File(['%PDF'], 'menu.pdf', { type: 'application/pdf' }));
      const sent = await whatsappPost(new Request('https://social.example/api/v1/whatsapp', { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'x-social-actor': 'brandbasket:u1' }, body: form }));
      assert.equal(sent.status, 200, await sent.clone().text());
    } finally {
      meta.mock.restore();
    }
    const chats = await get('externalId=shop-1&view=chats');
    assert.deepEqual(chats.body['inbox'], { reopenToAgent: true, pauseBot: false, autoAssign: false, agents: [] });
    assert.equal((chats.body['conversations'] as Array<{ assignee: string; unread: number }>)[0]?.assignee, 'u1');
  });
});

test("a template's file is uploaded as a sample or to be sent, and refused when the server has no Meta app", async () => {
  await withWhatsApp(async () => {
    const brand = await workspace('shop-1');
    await give([{ brand, phoneNumberId: '111222333' }]);
    const upload = async (action: string, type = 'image/png') => {
      const form = new FormData();
      form.set('externalId', 'shop-1');
      form.set('action', action);
      form.set('file', new File(['x'], 'a.png', { type }));
      const response = await whatsappPost(new Request('https://x/api/v1/whatsapp', { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'x-social-actor': 'user_42' }, body: form }));
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    delete process.env['FACEBOOK_APP_ID'];
    assert.equal((await upload('uploadTemplateSample')).status, 500);
    process.env['FACEBOOK_APP_ID'] = '100200300';
    const meta = mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const url = String(input);
      return Response.json(url.includes('/uploads') ? { id: 'upload:abc' } : url.includes('upload:') ? { h: '4::handle' } : { id: '700000000001' });
    });
    try {
      assert.deepEqual((await upload('uploadTemplateSample')).body, { ok: true, handle: '4::handle' });
      assert.deepEqual((await upload('uploadTemplateMedia')).body, { ok: true, mediaId: '700000000001' });
      assert.equal((await upload('uploadTemplateMedia', 'text/plain')).status, 400);
    } finally {
      meta.mock.restore();
    }
  });
});

test('"Count clicks" through the product API: the screen is told it can offer it, each person gets their own link, and an opened link shows as Clicked', async () => {
  await withWhatsApp(async () => {
    const origin = process.env['PUBLIC_ORIGIN'];
    process.env['PUBLIC_ORIGIN'] = 'https://social.example.test';
    try {
      const one = await workspace('shop-1');
      await give([{ brand: one, phoneNumberId: '111222333' }]);
      assert.equal(((await get('externalId=shop-1')).body['setup'] as Record<string, unknown>)['clickCounting'], true);
      await post({ externalId: 'shop-1', action: 'importContacts', text: '919800000001, Asha\n919800000002, Ravi', group: 'all', optIn: 'yes' });
      const template = await approvedTemplate('shop-1', 'sale_link', { ctas: [{ type: 'url', text: 'Shop', url: 'https://shop.example/sale', track: true }] });
      const campaign = String((await post({ externalId: 'shop-1', action: 'createCampaign', name: 'Links', templateId: template, group: 'all', params: ['x'] })).body['id']);
      sentTo = [];
      const meta = fakeMeta();
      try {
        await post({ externalId: 'shop-1', action: 'sendCampaign', id: campaign });
      } finally {
        meta.mock.restore();
      }
      const codes = sentTo.map((s) => String(s.body.template.components.find((c: any) => c.type === 'button').parameters[0].text));
      assert.equal(new Set(codes).size, 2);
      const opened = await follow(new Request(`https://x/api/click?c=${codes[1]}`, { headers: { 'user-agent': 'Mozilla/5.0 (iPhone)' } }));
      assert.equal(opened.headers.get('location'), 'https://shop.example/sale');
      const seen = await get(`externalId=shop-1&view=campaign&id=${campaign}`);
      assert.equal(seen.body['clickedTracked'], true);
      assert.deepEqual((seen.body['recipients'] as Array<Record<string, unknown>>).map((r) => [r['phone'], r['clicked']]), [['919800000001', false], ['919800000002', true]]);
    } finally {
      if (origin === undefined) delete process.env['PUBLIC_ORIGIN'];
      else process.env['PUBLIC_ORIGIN'] = origin;
    }
  });
});

test('the AI is told what to say, tried and switched on through the API, and only for the workspace of the call', async () => {
  await withWhatsApp(async () => {
    const brand = await workspace('shop-1');
    await workspace('shop-2');
    const refused = await post({ externalId: 'shop-1', action: 'setAi', mode: 'draft', knowledge: 'We sell tea.' });
    assert.deepEqual([refused.status, refused.body['code']], [409, 'CONFLICT'], 'no key on the server, so it cannot be switched on');
    process.env['WHATSAPP_AI_KEY'] = 'k';
    const model = mock.method(globalThis, 'fetch', async () => Response.json({ type: 'message', role: 'assistant', content: [{ type: 'text', text: '{"action":"reply","text":"We sell tea."}' }], stop_reason: 'end_turn' }));
    try {
      assert.equal((await post({ externalId: 'shop-1', action: 'setAi', mode: 'draft' })).body['code'], 'INVALID_REQUEST', 'nothing to answer from');
      const saved = await post({ externalId: 'shop-1', action: 'setAi', mode: 'draft', knowledge: 'We sell tea.', chats: { x: {} } });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      const view = (await get('externalId=shop-1&view=ai')).body;
      assert.deepEqual(view, { available: true, settings: { mode: 'draft', knowledge: 'We sell tea.', rules: '', bookingLink: '' }, usage: { used: 0, cap: 1000 } });
      assert.equal(((await get('externalId=shop-2&view=ai')).body['settings'] as { knowledge: string }).knowledge, '', 'another customer has none of it');
      assert.deepEqual((await post({ externalId: 'shop-1', action: 'tryAi', conversation: [{ from: 'customer', text: 'What do you sell?' }] })).body['answer'], { action: 'reply', text: 'We sell tea.' });
      const gone = await post({ externalId: 'shop-1', action: 'discardAiDraft', contact: '919800000001', id: 'nope' });
      assert.deepEqual([gone.status, gone.body['code']], [409, 'CONFLICT']);
      await give([{ brand, phoneNumberId: '111222333' }]);
      const chat = await get('externalId=shop-1&view=chat&contact=919800000001');
      assert.deepEqual(chat.body['ai'], { draft: null, last: null });
      process.env['SOCIAL_PUBLISHING_ENABLED'] = 'false';
      assert.equal((await post({ externalId: 'shop-1', action: 'sendAiDraft', contact: '919800000001', id: 'x', text: 'hi' })).body['code'], 'PUBLISHING_OFF');
    } finally {
      model.mock.restore();
      delete process.env['WHATSAPP_AI_KEY'];
    }
  });
});
