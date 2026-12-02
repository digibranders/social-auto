import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { POST as adsConnect } from '../api/_connect/ads.ts';
import { POST as adsManage } from '../api/_connect/ads-manage.ts';
import { POST as facebookConnect } from '../api/_connect/facebook.ts';
import { adsFor, adsToken } from './ads.ts';
import { addFacebookPages, type FacebookChannel } from './channels.ts';
import { addClient } from './clients.ts';
import { parseKey } from './crypto.ts';
import { call, CHANNEL_KEY, withProducts } from '../dev/product-test-kit.ts';
import { loadAds, loadChannels, saveChannels, saveClients } from './store.ts';

const EDIT = 'edit-secret-0123456789';
const KEY = parseKey(CHANNEL_KEY);
const ENV = ['EDIT_SECRET', 'FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'] as const;

/** A pretend Meta with two Facebook users. `loginAs` says who the next code belongs to. */
const USERS = {
  steve: { id: '1001', name: 'Steve J', token: 'long-steve', adAccount: { account_id: '2203087027276104', name: 'Steve J', currency: 'INR', account_status: 1 }, page: { id: '111222333', name: 'Brandbs' } },
  owner: { id: '2002', name: 'Shop Owner', token: 'long-owner', adAccount: { account_id: '777000999', name: 'Owner Ads', currency: 'INR', account_status: 1 }, page: { id: '444555666', name: 'Owner Page' } },
} as const;
type UserKey = keyof typeof USERS;

function pretendMeta(): { loginAs(user: UserKey): void; calls: string[] } {
  let current: UserKey = 'steve';
  const calls: string[] = [];
  mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    calls.push(url.pathname);
    const reply = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname.endsWith('/oauth/access_token')) return reply({ access_token: `short-${current}`.replace('short-', 'long-') });
    const token = url.searchParams.get('access_token') ?? '';
    const user = (Object.keys(USERS) as UserKey[]).find((k) => USERS[k].token === token);
    if (!user) return new Response(JSON.stringify({ error: { message: 'bad token' } }), { status: 400 });
    if (url.pathname.endsWith('/me/adaccounts')) return reply({ data: [USERS[user].adAccount] });
    if (url.pathname.endsWith('/me/accounts')) return reply({ data: [{ ...USERS[user].page, access_token: `page-${user}` }] });
    if (url.pathname.endsWith('/me')) return reply({ id: USERS[user].id, name: USERS[user].name });
    return new Response(JSON.stringify({ error: { message: `no route ${url.pathname}` } }), { status: 404 });
  });
  return { loginAs: (user) => (current = user), calls };
}

async function withMeta(run: (meta: ReturnType<typeof pretendMeta>) => Promise<void>): Promise<void> {
  await withProducts(async () => {
    const before = Object.fromEntries(ENV.map((n) => [n, process.env[n]]));
    process.env['EDIT_SECRET'] = EDIT;
    process.env['FACEBOOK_APP_ID'] = 'app-id';
    process.env['FACEBOOK_APP_SECRET'] = 'app-secret';
    const added = addClient({ clients: [] }, 'Acme Dental', new Set(), Date.now());
    const second = addClient(added.file, 'Beta Cafe', new Set(), Date.now());
    await saveClients(second.file, null);
    try {
      await run(pretendMeta());
    } finally {
      mock.restoreAll();
      for (const n of ENV) {
        if (before[n] === undefined) delete process.env[n];
        else process.env[n] = before[n];
      }
    }
  });
}

afterEach(() => mock.restoreAll());

const connect = (json: Record<string, unknown>, key: string | null = EDIT) => call(adsConnect, '/api/ads-connect', { key, json: { code: 'c', redirectUri: 'https://dash.test/api/ads-callback', ...json } });
const manage = (json: Record<string, unknown>, key: string | null = EDIT) => call(adsManage, '/api/ads-manage', { key, json });
const connectPosting = (json: Record<string, unknown>) => call(facebookConnect, '/api/facebook-connect', { key: EDIT, json: { code: 'c', redirectUri: 'https://dash.test/api/facebook-callback', ...json } });

test('the ads connection needs the dashboard secret, a known client and a valid mode, and saves nothing for a refusal', async () => {
  await withMeta(async () => {
    assert.equal((await connect({ brand: 'acme-dental' }, null)).status, 401);
    assert.equal((await connect({ brand: 'acme-dental' }, 'wrong-secret-0123456789')).status, 401);
    assert.equal((await connect({ brand: 'ghost' })).status, 400);
    assert.equal((await connect({ brand: 'acme-dental', mode: 'sideways' })).status, 400);
    assert.equal((await call(adsConnect, '/api/ads-connect', { key: EDIT, json: { brand: 'acme-dental' } })).status, 400);
    assert.deepEqual((await loadAds()).file.connections, []);
  });
});

test('with nothing connected for posting, the ads connection is saved encrypted and answers without the token', async () => {
  await withMeta(async (meta) => {
    meta.loginAs('steve');
    const answer = await connect({ brand: 'acme-dental', mode: 'same' });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const view = answer.body['connection'] as Record<string, unknown>;
    assert.equal(view['adAccountId'], 'act_2203087027276104');
    assert.equal(view['pageName'], 'Brandbs');
    assert.equal(view['source'], 'ads-first');
    assert.equal(JSON.stringify(answer.body).includes('long-steve'), false);
    const stored = adsFor((await loadAds()).file, 'acme-dental')!;
    assert.ok(!stored.token.includes('long-steve'));
    assert.equal(adsToken(stored, KEY), 'long-steve');
  });
});

async function postingBy(user: UserKey, brand = 'acme-dental'): Promise<void> {
  const { file, etag } = await loadChannels();
  await saveChannels(addFacebookPages(file, brand, [{ id: USERS[user].page.id, name: USERS[user].page.name, accessToken: `page-${user}` }], KEY, Date.now(), USERS[user].id), etag);
}

test('"same Facebook account" for ads accepts the posting login and refuses another', async () => {
  await withMeta(async (meta) => {
    await postingBy('steve');
    meta.loginAs('owner');
    const refused = await connect({ brand: 'acme-dental', mode: 'same' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body['code'], 'WRONG_ACCOUNT');
    assert.deepEqual((await loadAds()).file.connections, []);
    meta.loginAs('steve');
    const ok = await connect({ brand: 'acme-dental', mode: 'same' });
    assert.equal(ok.status, 200);
    assert.equal((ok.body['connection'] as Record<string, unknown>)['source'], 'same-as-posting');
    assert.equal((ok.body['connection'] as Record<string, unknown>)['pageName'], 'Brandbs');
  });
});

test('"a different Facebook account" for ads accepts another login and refuses the posting login', async () => {
  await withMeta(async (meta) => {
    await postingBy('steve');
    meta.loginAs('steve');
    const refused = await connect({ brand: 'acme-dental', mode: 'different' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body['code'], 'SAME_ACCOUNT');
    meta.loginAs('owner');
    const ok = await connect({ brand: 'acme-dental', mode: 'different' });
    assert.equal(ok.status, 200);
    const view = ok.body['connection'] as Record<string, unknown>;
    assert.equal(view['source'], 'different-account');
    assert.equal(view['adAccountId'], 'act_777000999');
    assert.equal(view['facebookUser'], 'Shop Owner');
  });
});

test('the other way round: posting is connected after ads, as the same or a different account', async () => {
  await withMeta(async (meta) => {
    meta.loginAs('steve');
    assert.equal((await connect({ brand: 'acme-dental', mode: 'any' })).status, 200);
    // posting as someone else, but asking for "same": refused, and no posting channel is saved
    meta.loginAs('owner');
    const wrong = await connectPosting({ brand: 'acme-dental', mode: 'same' });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body['code'], 'WRONG_ACCOUNT');
    assert.deepEqual((await loadChannels()).file.channels, []);
    // posting as the same login, asking for "different": refused
    meta.loginAs('steve');
    const clash = await connectPosting({ brand: 'acme-dental', mode: 'different' });
    assert.equal(clash.status, 409);
    assert.equal(clash.body['code'], 'SAME_ACCOUNT');
    // the matching choices work, and the posting channel remembers who approved it
    assert.equal((await connectPosting({ brand: 'acme-dental', mode: 'same' })).status, 200);
    const channel = (await loadChannels()).file.channels[0] as FacebookChannel;
    assert.equal(channel.fbUserId, '1001');
    meta.loginAs('owner');
    assert.equal((await connectPosting({ brand: 'beta-cafe', mode: 'different' })).status, 200);
  });
});

test('posting still connects with no mode, and an ad account is never shared between two clients', async () => {
  await withMeta(async (meta) => {
    meta.loginAs('steve');
    assert.equal((await connectPosting({ brand: 'acme-dental' })).status, 200);
    assert.equal((await connect({ brand: 'acme-dental' })).status, 200);
    const taken = await connect({ brand: 'beta-cafe' });
    assert.equal(taken.status, 409);
    assert.equal(taken.body['code'], 'ACCOUNT_IN_USE');
    assert.equal(adsFor((await loadAds()).file, 'beta-cafe'), undefined);
  });
});

test('choosing assets, confirming WhatsApp and disconnecting', async () => {
  await withMeta(async (meta) => {
    meta.loginAs('steve');
    assert.equal((await manage({ brand: 'acme-dental', action: 'disconnect' })).status, 404);
    await connect({ brand: 'acme-dental' });
    assert.equal((await manage({ brand: 'acme-dental', action: 'choose', whatsappConfirmed: true }, null)).status, 401);
    const confirmed = await manage({ brand: 'acme-dental', action: 'choose', whatsappConfirmed: true });
    assert.equal(confirmed.status, 200);
    assert.equal((confirmed.body['connection'] as Record<string, unknown>)['whatsappConfirmed'], true);
    const bad = await manage({ brand: 'acme-dental', action: 'choose', pageId: 'not-approved' });
    assert.equal(bad.status, 422);
    assert.equal(bad.body['code'], 'INVALID_CHOICE');
    assert.equal((await manage({ brand: 'acme-dental', action: 'choose', whatsappConfirmed: 'yes' })).status, 400);
    assert.equal((await manage({ brand: 'acme-dental', action: 'dance' })).status, 400);
    assert.equal((await manage({ brand: 'acme-dental', action: 'disconnect' })).status, 200);
    assert.deepEqual((await loadAds()).file.connections, []);
  });
});
