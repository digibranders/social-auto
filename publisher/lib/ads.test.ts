import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import {
  adAccountHolder,
  adAccountHealth,
  adAccountState,
  adsAuthorizeUrl,
  adsFor,
  adsToken,
  adsView,
  checkAccountMode,
  chooseAdsAssets,
  defaultAdAccount,
  defaultPage,
  fetchIdentity,
  listAdAccounts,
  listAdsPages,
  parseAdsFile,
  postingFacebook,
  postingRelation,
  removeAdsConnection,
  saveAdsConnection,
  AdsChoiceError,
  type AdsFile,
} from './ads.ts';
import { addFacebookPages, parseChannels } from './channels.ts';
import { parseKey } from './crypto.ts';

const KEY = parseKey('11'.repeat(32));
const NOW = Date.parse('2026-12-03T08:00:00Z');
const ME = { id: '1001', name: 'Steve J' };
const ACCOUNTS = [
  { id: 'act_2203087027276104', name: 'Steve J', currency: 'INR', state: 'active' as const },
  { id: 'act_555000111', name: 'Second', currency: 'INR', state: 'disabled' as const },
];
const PAGES = [{ id: '111222333', name: 'Brandbs' }, { id: '999', name: 'Other' }];

afterEach(() => mock.restoreAll());

function answer(body: unknown, ok = true): void {
  mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body), { status: ok ? 200 : 400, headers: { 'content-type': 'application/json' } }));
}

test('the ads link asks for ads permissions, or uses the configuration, and can force a fresh login', () => {
  const plain = new URL(adsAuthorizeUrl({ appId: '1', redirectUri: 'https://x/cb', state: 's' }));
  assert.match(plain.searchParams.get('scope') ?? '', /ads_management.*ads_read/);
  assert.equal(plain.searchParams.get('auth_type'), null);
  const business = new URL(adsAuthorizeUrl({ appId: '1', redirectUri: 'https://x/cb', state: 's', configId: '77', reauthenticate: true }));
  assert.equal(business.searchParams.get('config_id'), '77');
  assert.equal(business.searchParams.get('scope'), null);
  assert.equal(business.searchParams.get('auth_type'), 'reauthenticate');
});

test('Meta answers are read into identity, ad accounts and Pages', async () => {
  answer({ id: '1001', name: 'Steve J' });
  assert.deepEqual(await fetchIdentity('t'), ME);
  answer({ data: [{ account_id: '2203087027276104', name: 'Steve J', currency: 'INR', account_status: 1 }, { account_id: 'bad' }, { id: 'act_555000111', account_status: 2 }] });
  const accounts = await listAdAccounts('t');
  assert.deepEqual(accounts.map((a) => [a.id, a.state]), [['act_2203087027276104', 'active'], ['act_555000111', 'disabled']]);
  answer({ data: [{ id: '111222333', name: 'Brandbs' }, { name: 'no id' }] });
  assert.deepEqual(await listAdsPages('t'), [{ id: '111222333', name: 'Brandbs' }]);
  answer({ error: { message: 'bad token' } }, false);
  await assert.rejects(fetchIdentity('t'), /Meta identity failed/);
});

test('account states are plain words, and the health check says what Meta says without throwing', async () => {
  assert.deepEqual([1, 2, 3, 7, 101, 999].map(adAccountState), ['active', 'disabled', 'unsettled', 'in-review', 'closed', 'other']);
  answer({ account_status: 1, balance: '4500', currency: 'INR', funding_source_details: { id: '1', display_string: 'Visa 4242' } });
  assert.deepEqual(await adAccountHealth('t', 'act_1'), { ok: true, state: 'active', hasPaymentMethod: true, balance: 4500, currency: 'INR' });
  answer({ account_status: 2, currency: 'INR' });
  const disabled = await adAccountHealth('t', 'act_1');
  assert.equal(disabled.ok, false);
  assert.equal(disabled.hasPaymentMethod, null);
  assert.match(disabled.error ?? '', /disabled/);
  answer({ error: { message: 'nope' } }, false);
  assert.equal((await adAccountHealth('t', 'act_1')).ok, false);
});

const posting = (fbUserId?: string) => [{ pageId: '111222333', ...(fbUserId ? { fbUserId } : {}) }];

test('"same account" needs the posting login; "different" needs another; nothing connected means ads first', () => {
  const base = { login: ME, pages: PAGES };
  assert.deepEqual(checkAccountMode({ ...base, mode: 'same', posting: [] }), { ok: true, source: 'ads-first' });
  assert.deepEqual(checkAccountMode({ ...base, mode: 'different', posting: [] }), { ok: true, source: 'ads-first' });
  // the posting login is known
  assert.deepEqual(checkAccountMode({ ...base, mode: 'same', posting: posting('1001') }), { ok: true, source: 'same-as-posting' });
  assert.equal(checkAccountMode({ ...base, mode: 'same', posting: posting('2002') }).ok, false);
  assert.deepEqual(checkAccountMode({ ...base, mode: 'different', posting: posting('2002') }), { ok: true, source: 'different-account' });
  const clash = checkAccountMode({ ...base, mode: 'different', posting: posting('1001') });
  assert.equal(clash.ok === false && clash.code, 'SAME_ACCOUNT');
  const wrong = checkAccountMode({ ...base, mode: 'same', posting: posting('2002') });
  assert.equal(wrong.ok === false && wrong.code, 'WRONG_ACCOUNT');
});

test('without a recorded login the shared Page decides, and an undecidable "different" is accepted', () => {
  assert.deepEqual(checkAccountMode({ mode: 'same', login: ME, pages: PAGES, posting: posting() }), { ok: true, source: 'same-as-posting' });
  assert.equal(checkAccountMode({ mode: 'same', login: ME, pages: [{ id: '5', name: 'x' }], posting: posting() }).ok, false);
  assert.equal(checkAccountMode({ mode: 'different', login: ME, pages: PAGES, posting: posting() }).ok, false);
  assert.deepEqual(checkAccountMode({ mode: 'different', login: ME, pages: [{ id: '5', name: 'x' }], posting: posting() }), { ok: true, source: 'different-account' });
  assert.deepEqual(checkAccountMode({ mode: 'any', login: ME, pages: PAGES, posting: posting('1001') }), { ok: true, source: 'same-as-posting' });
  assert.deepEqual(checkAccountMode({ mode: 'any', login: ME, pages: PAGES, posting: posting('2002') }), { ok: true, source: 'different-account' });
});

test('defaults prefer an active ad account and a Page already used for posting', () => {
  assert.equal(defaultAdAccount([ACCOUNTS[1]!, ACCOUNTS[0]!])?.id, 'act_2203087027276104');
  assert.equal(defaultAdAccount([ACCOUNTS[1]!])?.id, 'act_555000111');
  assert.equal(defaultAdAccount([]), undefined);
  assert.equal(defaultPage(PAGES, ['999'])?.id, '999');
  assert.equal(defaultPage(PAGES, [])?.id, '111222333');
});

function saved(): AdsFile {
  return saveAdsConnection({ connections: [] }, { brand: 'acme', login: ME, userToken: 'long-token', adAccounts: ACCOUNTS, pages: PAGES, adAccountId: 'act_2203087027276104', pageId: '111222333', source: 'ads-first' }, KEY, NOW);
}

test('a connection keeps the login encrypted, dates its end, round-trips, and hides the token from the view', () => {
  const file = saved();
  const connection = adsFor(file, 'acme')!;
  assert.equal(connection.id, 'ads:2203087027276104');
  assert.ok(!connection.token.includes('long-token'));
  assert.equal(adsToken(connection, KEY), 'long-token');
  assert.equal(connection.tokenExpiresAt, new Date(NOW + 60 * 86_400_000).toISOString());
  assert.deepEqual(parseAdsFile(JSON.parse(JSON.stringify(file))), file);
  const view = adsView(connection);
  assert.equal(JSON.stringify(view).includes('v1.'), false);
  assert.equal(view.adAccountName, 'Steve J');
  assert.equal(view.pageName, 'Brandbs');
  assert.equal(view.whatsappConfirmed, false);
  assert.throws(() => parseAdsFile({}), /connections/);
  assert.throws(() => parseAdsFile({ connections: [{ id: 'x' }] }), /non-empty string/);
});

test('connecting again replaces that client\'s connection and leaves other clients alone', () => {
  const other = saveAdsConnection(saved(), { brand: 'beta', login: ME, userToken: 't2', adAccounts: [ACCOUNTS[1]!], pages: PAGES, adAccountId: 'act_555000111', pageId: '999', source: 'different-account' }, KEY, NOW);
  assert.equal(other.connections.length, 2);
  const again = saveAdsConnection(other, { brand: 'acme', login: ME, userToken: 't3', adAccounts: ACCOUNTS, pages: PAGES, adAccountId: 'act_2203087027276104', pageId: '999', source: 'same-as-posting' }, KEY, NOW + 1000);
  assert.equal(again.connections.length, 2);
  assert.equal(adsToken(adsFor(again, 'acme')!, KEY), 't3');
  assert.equal(adAccountHolder(other, 'act_555000111', 'acme'), 'beta');
  assert.equal(adAccountHolder(other, 'act_555000111', 'beta'), null);
  assert.deepEqual(removeAdsConnection(other, 'beta').connections.map((c) => c.brand), ['acme']);
});

test('only approved ad accounts and Pages can be chosen, an ad account held by another client cannot, and WhatsApp is a recorded confirmation', () => {
  const file = saved();
  assert.equal(adsFor(chooseAdsAssets(file, 'acme', { whatsappConfirmed: true }), 'acme')?.whatsappConfirmed, true);
  assert.equal(adsFor(chooseAdsAssets(file, 'acme', { pageId: '999' }), 'acme')?.pageId, '999');
  assert.equal(adsFor(chooseAdsAssets(file, 'acme', { adAccountId: 'act_555000111' }), 'acme')?.id, 'ads:555000111');
  assert.throws(() => chooseAdsAssets(file, 'acme', { adAccountId: 'act_1' }), AdsChoiceError);
  assert.throws(() => chooseAdsAssets(file, 'acme', { pageId: '5' }), /not approved/);
  assert.throws(() => chooseAdsAssets(file, 'nobody', { pageId: '999' }), /no paid ads connection/);
  const held = saveAdsConnection(file, { brand: 'beta', login: ME, userToken: 't', adAccounts: [ACCOUNTS[1]!], pages: PAGES, adAccountId: 'act_555000111', pageId: '999', source: 'ads-first' }, KEY, NOW);
  assert.throws(() => chooseAdsAssets(held, 'acme', { adAccountId: 'act_555000111' }), /already used by another client/);
});

test('posting Facebook connections remember the login that approved them, and older ones still load', () => {
  const channels = addFacebookPages({ channels: [] }, 'acme', [{ id: '111222333', name: 'Brandbs', accessToken: 'page-token' }], KEY, NOW, '1001');
  assert.deepEqual(postingFacebook(channels, 'acme'), [{ pageId: '111222333', fbUserId: '1001' }]);
  assert.deepEqual(postingFacebook(channels, 'other'), []);
  assert.deepEqual(parseChannels(JSON.parse(JSON.stringify(channels))), channels);
  const old = addFacebookPages({ channels: [] }, 'acme', [{ id: '111222333', name: 'Brandbs', accessToken: 'page-token' }], KEY, NOW);
  assert.equal(old.channels[0] && 'fbUserId' in old.channels[0], false);
  assert.equal(postingFacebook(old, 'acme')[0]?.fbUserId, undefined);
  assert.throws(() => parseChannels({ channels: [{ ...channels.channels[0], fbUserId: '' }] }), /fbUserId/);
});

test('how the ads login relates to posting is worked out from what is connected now', () => {
  const none = { channels: [] };
  assert.equal(postingRelation(none, 'acme', '1001'), 'none');
  const mine = addFacebookPages(none, 'acme', [{ id: '111222333', name: 'Brandbs', accessToken: 'p' }], KEY, NOW, '1001');
  assert.equal(postingRelation(mine, 'acme', '1001'), 'same');
  assert.equal(postingRelation(mine, 'acme', '2002'), 'different');
  assert.equal(postingRelation(mine, 'other', '1001'), 'none');
  const older = addFacebookPages(none, 'acme', [{ id: '111222333', name: 'Brandbs', accessToken: 'p' }], KEY, NOW);
  assert.equal(postingRelation(older, 'acme', '1001'), 'unknown');
});
