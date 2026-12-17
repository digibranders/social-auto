import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { createSession, SESSION_COOKIE } from '../lib/security.ts';
import { GET, POST } from '../api/store.ts';

const originalFetch = globalThis.fetch;
let calls: Array<{ url: string; init: RequestInit }> = [];

beforeEach(() => {
  process.env['SESSION_SECRET'] = 'session-secret';
  process.env['REVIEW_URL'] = 'http://127.0.0.1:4012';
  process.env['REVIEW_SECRET'] = 'review-secret-0123456789';
  calls = [];
  globalThis.fetch = (async (url: URL | string, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ batch: null }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const cookie = `${SESSION_COOKIE}=`;
const signed = (): string => cookie + createSession('session-secret', Date.now());
const get = (query: string, signedIn = true): Request => new Request(`https://dash.example/api/store?${query}`, { headers: signedIn ? { cookie: signed() } : {} });
const post = (body: unknown, origin = 'https://dash.example'): Request => new Request('https://dash.example/api/store', { method: 'POST', headers: { host: 'dash.example', cookie: signed(), origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('only a signed-in person on this site reaches the store posts', async () => {
  assert.equal((await GET(get('brand=acme', false))).status, 401);
  assert.equal((await POST(post({ action: 'make', brand: 'acme', site: 'shop.example' }, 'https://evil.example'))).status, 403);
  assert.equal(calls.length, 0);
});

test('requests go to the engine with fixed addresses only', async () => {
  await GET(get('brand=acme'));
  await GET(get('brand=acme&view=image&id=2'));
  await POST(post({ action: 'make', brand: 'acme', site: 'shop.example' }));
  await POST(post({ action: 'check', brand: 'acme', id: '2' }));
  assert.deepEqual(calls.map((c) => c.url.replace('http://127.0.0.1:4012', '')), ['/review/store/acme', '/review/store/acme/2/image', '/review/store/acme', '/review/store/acme/2/check']);
  assert.equal(calls[2]!.init.body, JSON.stringify({ site: 'shop.example' }));
});

test('a brand or post id that could change the address is refused', async () => {
  assert.equal((await GET(get('brand=..%2Fx'))).status, 400);
  assert.equal((await POST(post({ action: 'check', brand: 'acme', id: '../1' }))).status, 400);
  assert.equal((await POST(post({ action: 'make', brand: 'acme', site: '' }))).status, 400);
  assert.equal(calls.length, 0);
});
