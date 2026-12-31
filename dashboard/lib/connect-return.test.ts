import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { GET as connect } from '../api/connect.ts';
import { GET as google } from '../api/google/[step].ts';
import { backUrl, clearedReturnCookie, returnCookie } from './connect-return.ts';
import { createInvite } from './linkedin-flow.ts';

const BACK = 'https://app.brandbasket.in/social';
const SECRET = 'i'.repeat(40);
const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };

/** The four networks: how each connection starts, comes back, and the cookie it keeps. */
const NETWORKS = [
  { platform: 'facebook', open: connect, start: '/api/facebook-start', callback: '/api/facebook-callback', cookie: 'fb_connect' },
  { platform: 'instagram', open: connect, start: '/api/instagram-start', callback: '/api/instagram-callback', cookie: 'ig_connect' },
  { platform: 'linkedin', open: connect, start: '/api/linkedin-start', callback: '/api/linkedin-callback', cookie: 'li_connect' },
  { platform: 'google', open: google, start: '/api/google/start', callback: '/api/google/callback', cookie: 'g_connect' },
] as const;

const call = (path: string, cookies: Record<string, string> = {}): Request =>
  new Request(`http://localhost:4010${path}`, { headers: { cookie: Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join('; ') } });
const cookieOf = (response: Response, name: string): string | undefined =>
  response.headers.getSetCookie().find((cookie) => cookie.startsWith(`${name}=`))?.split(';')[0]?.slice(name.length + 1);
const whereTo = (response: Response): Record<string, string> => {
  const url = new URL(response.headers.get('location') as string);
  return { page: url.origin + url.pathname, ...Object.fromEntries(url.searchParams) };
};

beforeEach(() => {
  Object.assign(process.env, {
    SESSION_SECRET: 's'.repeat(40), INVITE_SECRET: SECRET, COOKIE_INSECURE: '1', EDIT_URL: 'http://127.0.0.1:1', EDIT_SECRET: 'edit',
    FACEBOOK_APP_ID: 'fb', INSTAGRAM_APP_ID: 'ig', LINKEDIN_CLIENT_ID: 'li', GOOGLE_CLIENT_ID: 'g',
  });
  delete process.env['INSTAGRAM_LOGIN'];
  delete process.env['LINKEDIN_PAGES'];
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
});

const startOf = (network: (typeof NETWORKS)[number], returnUrl?: string): Promise<Response> =>
  Promise.resolve(network.open(call(`${network.start}?invite=${encodeURIComponent(createInvite(SECRET, 'acme', Date.now(), undefined, returnUrl))}`)));

for (const network of NETWORKS) {
  test(`${network.platform}: a customer whose 30 minutes ran out goes back to the product, which is told why`, async () => {
    const back = cookieOf(await startOf(network, BACK), `${network.cookie}_back`);
    assert.ok(back);
    const late = await network.open(call(`${network.callback}?code=x&state=y`, { [`${network.cookie}_back`]: back }));
    assert.equal(late.status, 302);
    assert.deepEqual(whereTo(late), { page: BACK, social: 'failed', channel: network.platform, reason: 'EXPIRED' });
    assert.equal(cookieOf(late, `${network.cookie}_back`), '');
  });

  test(`${network.platform}: a late Cancel goes back to the product too`, async () => {
    const back = cookieOf(await startOf(network, BACK), `${network.cookie}_back`) as string;
    const late = await network.open(call(`${network.callback}?error=access_denied`, { [`${network.cookie}_back`]: back }));
    assert.deepEqual(whereTo(late), { page: BACK, social: 'denied', channel: network.platform });
  });

  test(`${network.platform}: a link with no return address forgets an earlier one`, async () => {
    assert.equal(cookieOf(await startOf(network), `${network.cookie}_back`), '');
  });

  test(`${network.platform}: with nothing remembered the person sees the plain page`, async () => {
    const lost = await network.open(call(`${network.callback}?code=x&state=y`));
    assert.equal(lost.status, 400);
    assert.match(await lost.text(), /run out of time/);
  });
}

test('the Google listing page that waited too long sends the customer back', async () => {
  const back = cookieOf(await startOf(NETWORKS[3], BACK), 'g_connect_back') as string;
  const late = await google(call('/api/google/choose', { g_connect_back: back }));
  assert.deepEqual(whereTo(late), { page: BACK, social: 'failed', channel: 'google', reason: 'EXPIRED' });
});

/** Starts a connection, then comes back approved while the publisher answers with the given status. */
async function approved(network: (typeof NETWORKS)[number], status: number, body: object = {}): Promise<Response> {
  const saved = cookieOf(await startOf(network, BACK), network.cookie) as string;
  globalThis.fetch = async () => Response.json(body, { status });
  return network.open(call(`${network.callback}?code=x&state=${saved.split('.')[0]}`, { [network.cookie]: saved }));
}

test('the product is told when no Page, no business account or no listing was given', async () => {
  assert.deepEqual(whereTo(await approved(NETWORKS[0], 422)), { page: BACK, social: 'failed', channel: 'facebook', reason: 'NO_PAGE' });
  assert.deepEqual(whereTo(await approved(NETWORKS[1], 422)), { page: BACK, social: 'failed', channel: 'instagram', reason: 'NO_ACCOUNT' });
  assert.deepEqual(whereTo(await approved(NETWORKS[3], 422)), { page: BACK, social: 'failed', channel: 'google', reason: 'NO_LOCATION' });
});

test('any other refusal stays a plain failure, and a good answer is connected', async () => {
  for (const network of NETWORKS) assert.deepEqual(whereTo(await approved(network, 502)), { page: BACK, social: 'failed', channel: network.platform });
  assert.deepEqual(whereTo(await approved(NETWORKS[0], 200)), { page: BACK, social: 'connected', channel: 'facebook' });
});

test('only a safe address is remembered or followed', () => {
  assert.match(returnCookie('x', BACK), /^x_back=[A-Za-z0-9_-]+; HttpOnly; SameSite=Lax; Path=\/api; Max-Age=86400$/);
  assert.match(returnCookie('x', BACK, true), /; Secure; /);
  assert.equal(returnCookie('x', null), clearedReturnCookie('x'));
  assert.throws(() => returnCookie('x', 'http://evil.example/'));
  const forged = Buffer.from('http://evil.example/').toString('base64url');
  assert.equal(backUrl(call('/', { x_back: forged }), 'x'), null);
  assert.equal(backUrl(call('/', { x_back: Buffer.from('javascript:alert(1)').toString('base64url') }), 'x'), null);
  assert.equal(backUrl(call('/'), 'x'), null);
});
