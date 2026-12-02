/**
 * A pretend Meta for local testing of paid-ads connect (and Facebook posting connect) with two Facebook users: it answers the
 * way the Graph API documentation says and refuses malformed requests. It proves OUR side works; it cannot prove Meta accepts it.
 * It also answers the Marketing API calls of a campaign (dev/fake-marketing.ts) with made-up objects; nothing is real and nothing is spent.
 *
 *   node --import ./dev/resolver.ts dev/fake-meta-ads.ts      (listens on 127.0.0.1:4042)
 *   GET /__login?user=steve|owner   who is "logged in" to Facebook from now on (default steve)
 *   GET /__state                    who is logged in, and the last authorize link's options
 */
import { FakeMarketing } from './fake-marketing.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

const PORT = 4042;
const BASE = `http://127.0.0.1:${PORT}`;

const USERS = {
  steve: { id: '1001', name: 'Steve J', adAccount: { account_id: '2203087027276104', name: 'Steve J', currency: 'INR', account_status: 1 }, page: { id: '111222333', name: 'Brandbs' } },
  owner: { id: '2002', name: 'Shop Owner', adAccount: { account_id: '777000999', name: 'Owner Ads', currency: 'INR', account_status: 1 }, page: { id: '444555666', name: 'Owner Page' } },
} as const;
type UserKey = keyof typeof USERS;

const marketing = new FakeMarketing(USERS.steve.adAccount.account_id, 'long-steve');
let current: UserKey = 'steve';
let lastAuthorize: Record<string, string | null> = {};

async function form(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return new URLSearchParams(Buffer.concat(chunks).toString());
}

/** The body of a request as text plus its size, for multipart picture uploads where only the access token and the size matter. */
async function rawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function send(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

const refused = (res: ServerResponse, message: string): void => send(res, 400, { error: { message, type: 'OAuthException' } });
const userOfToken = (token: string | null): UserKey | undefined => (Object.keys(USERS) as UserKey[]).find((k) => token === `long-${k}`);

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', BASE);
  const route = `${req.method} ${url.pathname}`;
  try {
    if (route === 'GET /__login') {
      const user = url.searchParams.get('user');
      if (user !== 'steve' && user !== 'owner') return refused(res, 'user must be steve or owner');
      current = user;
      return send(res, 200, { loggedInAs: current });
    }
    if (route === 'GET /__state') return send(res, 200, { loggedInAs: current, lastAuthorize });
    if (route === 'GET /dialog/oauth') {
      const redirect = url.searchParams.get('redirect_uri');
      const state = url.searchParams.get('state');
      if (!redirect || !state || !url.searchParams.get('client_id')) return refused(res, 'missing client_id, redirect_uri or state');
      const scope = url.searchParams.get('scope') ?? '';
      if (!url.searchParams.get('config_id') && !scope.includes('ads_management') && !scope.includes('pages_manage_posts')) return refused(res, 'missing scope');
      lastAuthorize = { scope: scope || null, config_id: url.searchParams.get('config_id'), auth_type: url.searchParams.get('auth_type') };
      const back = new URL(redirect);
      back.searchParams.set('code', `fake-code-${current}`);
      back.searchParams.set('state', state);
      res.writeHead(302, { location: back.toString() });
      return void res.end();
    }
    if (route === 'POST /oauth/access_token') {
      const body = await form(req);
      if (!body.get('client_id') || !body.get('client_secret')) return refused(res, 'missing app credentials');
      if (body.get('grant_type') === 'fb_exchange_token') {
        const user = (Object.keys(USERS) as UserKey[]).find((k) => body.get('fb_exchange_token') === `short-${k}`);
        return user ? send(res, 200, { access_token: `long-${user}` }) : refused(res, 'bad user token');
      }
      const user = (Object.keys(USERS) as UserKey[]).find((k) => body.get('code') === `fake-code-${k}`);
      if (user && body.get('redirect_uri')) return send(res, 200, { access_token: `short-${user}` });
      return refused(res, 'bad code');
    }
    // Marketing API: city search, ad objects, pictures, status changes and numbers, all with the owner's login.
    if (url.pathname === '/search' || /^\/act_\d+\/(campaigns|adsets|adimages|adcreatives|ads|insights)$/.test(url.pathname) || (req.method === 'POST' && /^\/\d+$/.test(url.pathname)) || (req.method === 'GET' && url.searchParams.get('access_token') === 'long-steve' && (url.searchParams.get('ids') || (/^\/\d+$/.test(url.pathname) && url.searchParams.get('fields'))))) {
      const fields: Record<string, string> = Object.fromEntries(url.searchParams);
      let imageBytes: number | undefined;
      if (req.method === 'POST') {
        const raw = await rawBody(req);
        if ((req.headers['content-type'] ?? '').startsWith('multipart/')) {
          const text = raw.toString('latin1');
          const token = /name="access_token"\r\n\r\n([^\r]*)/.exec(text)?.[1];
          if (token) fields['access_token'] = token;
          const file = /name="bytes"[^]*?\r\n\r\n/.exec(text);
          imageBytes = file ? raw.length - (file.index + file[0].length) : raw.length;
        } else for (const [k, v] of new URLSearchParams(raw.toString())) fields[k] = v;
      }
      const [status, body] = marketing.handle(req.method ?? 'GET', url.pathname, fields, imageBytes);
      return send(res, status, body);
    }
    // Test helper: pretend every ad has these numbers, e.g. /__insights?spend=120&chats=4. Add effective=WITH_ISSUES to pretend Meta rejected them all.
    if (route === 'GET /__insights') {
      const n = (key: string): number => Number(url.searchParams.get(key) ?? 0) || 0;
      for (const ad of marketing.all('ad')) {
        marketing.insights.set(ad.id, { spend: n('spend'), impressions: n('impressions') || n('spend') * 40, reach: n('reach') || n('spend') * 30, clicks: n('clicks') || n('chats') * 3, chats: n('chats') });
        if (url.searchParams.get('effective')) marketing.effective.set(ad.id, url.searchParams.get('effective') as string);
      }
      return send(res, 200, { ads: marketing.all('ad').length });
    }
    if (route === 'GET /__marketing') return send(res, 200, { calls: marketing.calls, objects: [...marketing.objects.values()] });
    const user = userOfToken(url.searchParams.get('access_token'));
    if (req.method === 'GET' && url.pathname === '/me') return user ? send(res, 200, { id: USERS[user].id, name: USERS[user].name }) : refused(res, 'bad user token');
    if (req.method === 'GET' && url.pathname === '/me/adaccounts') return user ? send(res, 200, { data: [USERS[user].adAccount] }) : refused(res, 'bad user token');
    if (req.method === 'GET' && url.pathname === '/me/accounts') return user ? send(res, 200, { data: [{ ...USERS[user].page, access_token: `page-token-${user}` }] }) : refused(res, 'bad user token');
    const account = /^\/act_(\d+)$/.exec(url.pathname);
    if (req.method === 'GET' && account) {
      const owner = user && USERS[user].adAccount.account_id === account[1] ? USERS[user] : undefined;
      if (!owner) return refused(res, 'that ad account is not available to this login');
      return send(res, 200, { account_status: 1, balance: '0', currency: 'INR', funding_source_details: { id: '9001', display_string: 'Visa ending 4242' } });
    }
    const pageRoute = /^\/(\d+)$/.exec(url.pathname);
    if (req.method === 'GET' && pageRoute) {
      const page = Object.values(USERS).find((u) => u.page.id === pageRoute[1])?.page;
      const pageUser = (Object.keys(USERS) as UserKey[]).find((k) => url.searchParams.get('access_token') === `page-token-${k}`);
      return page && pageUser ? send(res, 200, { id: page.id, name: page.name }) : refused(res, 'bad page token');
    }
    return send(res, 404, { error: { message: `no such route ${route}` } });
  } catch (error) {
    return send(res, 500, { error: { message: error instanceof Error ? error.message : String(error) } });
  }
}).listen(PORT, '127.0.0.1', () => console.log(`fake Meta (ads) on ${BASE}`));
