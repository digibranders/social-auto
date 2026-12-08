import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { GET } from '../api/whatsapp-media.ts';
import { createSession, SESSION_COOKIE } from '../lib/security.ts';
import { parseWhatsApp } from '../shared/whatsapp.ts';
import { matchRoute } from './routes.ts';

const originalFetch = globalThis.fetch;
let asked: Array<{ url: string; auth: string | null }> = [];
let answer = (): Response => new Response('0123456789', { headers: { 'content-type': 'audio/ogg', 'content-disposition': 'inline', 'content-security-policy': "default-src 'none'; sandbox" } });

beforeEach(() => {
  process.env['SESSION_SECRET'] = 'session-secret';
  process.env['EDIT_URL'] = 'http://publisher.local';
  process.env['EDIT_SECRET'] = 'edit-secret';
  asked = [];
  globalThis.fetch = async (input, init) => {
    asked.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') });
    return answer();
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const cookie = (): string => `${SESSION_COOKIE}=${createSession('session-secret', Date.now())}`;
const get = (query: string, headers: Record<string, string> = {}, signedIn = true): Request =>
  new Request(`https://dash.example/api/whatsapp-media${query}`, { headers: { ...(signedIn ? { cookie: cookie() } : {}), ...headers } });
const query = '?brand=fynix-digital&id=wamid.HB%2Bx%3D';

test('a signed-in person gets the file, asked for with the server secret', async () => {
  const response = await GET(get(query));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '0123456789');
  assert.equal(response.headers.get('content-type'), 'audio/ogg');
  assert.equal(response.headers.get('content-disposition'), 'inline');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(response.headers.get('content-security-policy') ?? '', /sandbox/);
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.equal(asked[0]?.url, 'http://publisher.local/api/whatsapp-media?brand=fynix-digital&id=wamid.HB%2Bx%3D');
  assert.equal(asked[0]?.auth, 'Bearer edit-secret');
  assert.equal(matchRoute('GET', '/api/whatsapp-media').kind, 'ok');
});

test('a player can ask for a part of the file, which Safari needs for sound and video', async () => {
  const part = await GET(get(query, { range: 'bytes=2-5' }));
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await part.text(), '2345');
  assert.equal(await (await GET(get(query, { range: 'bytes=7-' }))).text(), '789');
  assert.equal(await (await GET(get(query, { range: 'bytes=-3' }))).text(), '789');
  assert.equal((await GET(get(query, { range: 'bytes=20-' }))).status, 416);
});

test('nobody else, and no other kind of address, gets anything', async () => {
  assert.equal((await GET(get(query, {}, false))).status, 401);
  assert.equal((await GET(get('?brand=unassigned&id=wamid.x'))).status, 400);
  assert.equal((await GET(get('?brand=..%2Fx&id=wamid.x'))).status, 400);
  assert.equal((await GET(get('?brand=fynix-digital&id=a%20b'))).status, 400);
  assert.equal(asked.length, 0);
});

test('the reason a file cannot be shown comes through', async () => {
  answer = () => Response.json({ error: 'This file is no longer available. WhatsApp keeps files for 7 days.' }, { status: 410 });
  const response = await GET(get(query));
  assert.equal(response.status, 410);
  assert.match(((await response.json()) as { error: string }).error, /7 days/);
});

test('the screen learns what kind of file a message has, never Meta\'s id for it', () => {
  const message = (id: string, media?: Record<string, string>) => ({ id, direction: 'in', contact: '919800000001', type: 'x', text: '[x]', at: '2026-12-08T12:00:00.000Z', ...(media ? { media } : {}) });
  const data = parseWhatsApp({
    messages: [message('a', { id: '1', mime: 'image/webp' }), message('b', { id: '2', mime: 'audio/ogg' }), message('c', { id: '3', mime: 'video/mp4' }), message('d', { id: '4', mime: 'application/pdf', name: 'bill.pdf' }), message('e')],
  });
  assert.deepEqual(data.messages.map((m) => m.media), [{ kind: 'image', name: null }, { kind: 'audio', name: null }, { kind: 'video', name: null }, { kind: 'file', name: 'bill.pdf' }, null]);
});
