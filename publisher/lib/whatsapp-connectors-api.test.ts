import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { startFakeSheets, type FakeGoogle } from '../dev/fake-sheets.ts';

let dir = '';
let fake: FakeGoogle;
let target: Server;
let targetBase = '';
const targetSeen: Array<{ url: string; auth: string | undefined; method: string }> = [];
process.env['EDIT_SECRET'] = 'edit-secret';
process.env['CRON_SECRET'] = 'cron-secret';
process.env['CHANNEL_KEY'] = '07'.repeat(32);
process.env['SOCIAL_PUBLISHING_ENABLED'] = 'true';
process.env['PUBLIC_ORIGIN'] = 'https://social.example.com/publisher';
process.env['DASHBOARD_ORIGIN'] = 'https://social.example.com';
process.env['GOOGLE_CLIENT_ID'] = 'cid';
process.env['GOOGLE_CLIENT_SECRET'] = 'csecret';
// The test-only allowance for a web target on this machine (ignored unless NODE_ENV is "test"; never set in production).
process.env['NODE_ENV'] = 'test';
process.env['WHATSAPP_HTTP_ALLOW_LOOPBACK'] = '1';
delete process.env['WHATSAPP_AUTOMATION'];
delete process.env['WHATSAPP_GRAPH_URL'];

const { GET, POST } = await import('../api/whatsapp-crm.ts');
const callback = (await import('../api/_connect/whatsapp-google.ts')).GET;
const { saveClients, saveWhatsAppNumbers, loadConnectors, loadFlowSessions } = await import('./store.ts');
const { onIncoming } = await import('./whatsapp-automation.ts');
const { encrypt, parseKey } = await import('./crypto.ts');
const { matchRoute } = await import('../server/routes.ts');
const { clearTokenCache } = await import('./whatsapp-connector-run.ts');
const realFetch = globalThis.fetch;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-connectors-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  await saveClients({ clients: [{ brand: 'oyechats', createdAt: new Date().toISOString() }] }, null);
  const key = parseKey('07'.repeat(32));
  await saveWhatsAppNumbers({ numbers: [{ brand: 'brandbasket', phoneNumberId: '111222333', wabaId: '999000111', token: encrypt('BB-TOKEN', key) }, { brand: 'oyechats', phoneNumberId: '444555666', wabaId: '999000222', token: encrypt('OC-TOKEN', key) }] }, null);
  fake = await startFakeSheets();
  process.env['GOOGLE_AUTHORIZE_URL'] = `${fake.base}/o/oauth2/v2/auth`;
  process.env['GOOGLE_TOKEN_URL'] = `${fake.base}/token`;
  process.env['GOOGLE_USERINFO_URL'] = `${fake.base}/userinfo`;
  process.env['GOOGLE_SHEETS_URL'] = fake.base;
  target = createServer((req, res) => {
    targetSeen.push({ url: req.url ?? '', auth: req.headers['x-api-key'] as string | undefined, method: req.method ?? '' });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: { status: 'shipped', eta: '2 days' } }));
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  targetBase = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
});
after(async () => {
  await fake.close();
  target.closeAllConnections();
  target.close();
  await rm(dir, { recursive: true, force: true });
});

const authed = { authorization: 'Bearer edit-secret' };
const post = (brand: string, body: Record<string, unknown>): Promise<Response> =>
  POST(new Request('https://x/api/whatsapp-crm', { method: 'POST', headers: { ...authed, 'content-type': 'application/json' }, body: JSON.stringify({ brand, ...body }) }));
const ok = async (brand: string, body: Record<string, unknown>): Promise<Record<string, any>> => {
  const answer = await post(brand, body);
  assert.equal(answer.status, 200, JSON.stringify(await answer.clone().json()));
  return (await answer.json()) as Record<string, any>;
};
const read = async (brand: string): Promise<Record<string, any>> => (await (await GET(new Request(`https://x/api/whatsapp-crm?brand=${brand}`, { headers: authed }))).json()) as never;

/** Signs in through the pretend Google and returns the callback address Google would send the browser to. */
async function consentFor(url: string): Promise<string> {
  const answer = await realFetch(url, { redirect: 'manual' });
  assert.equal(answer.status, 302, await answer.clone().text());
  return answer.headers.get('location') ?? '';
}
const callbackOf = (location: string): Promise<Response> => callback(new Request(location));
const resultOf = (response: Response): string => (response.headers.get('location') ?? '').split('/').pop() ?? '';

async function connectGoogle(brand: string, connectionId?: string): Promise<string> {
  const { url } = await ok(brand, { action: 'googleSheetsConnectUrl', ...(connectionId ? { connectionId } : {}) });
  const back = await callbackOf(await consentFor(url));
  assert.equal(resultOf(back), 'connected', back.headers.get('location') ?? '');
  const list = (await read(brand))['connections'] as Array<{ id: string; kind: string; meta: { email?: string } }>;
  return (list.filter((c) => c.kind === 'googleSheets').at(-1) as { id: string }).id;
}

test('a listing has the connections without any secret, and says whether Google can be connected here', async () => {
  const view = await read('brandbasket');
  assert.deepEqual(view['connections'], []);
  assert.deepEqual(view['connectors'], { googleSheets: true });
  const saved = process.env['GOOGLE_CLIENT_SECRET'];
  delete process.env['GOOGLE_CLIENT_SECRET'];
  assert.deepEqual((await read('brandbasket'))['connectors'], { googleSheets: false });
  process.env['GOOGLE_CLIENT_SECRET'] = saved;
});

test('a saved header is kept encrypted, is never shown again, and can be renamed and removed', async () => {
  const made = await ok('brandbasket', { action: 'addHttpAuth', label: ' Orders API ', headerName: 'X-Api-Key', headerValue: 'TOP-SECRET-VALUE' });
  assert.ok(!JSON.stringify(made).includes('TOP-SECRET'));
  const answer = await read('brandbasket');
  assert.ok(!JSON.stringify(answer).includes('TOP-SECRET'));
  const [c] = answer['connections'] as Array<Record<string, unknown>>;
  assert.deepEqual(Object.keys(c ?? {}).sort(), ['createdAt', 'id', 'kind', 'label', 'meta', 'status']);
  assert.deepEqual({ kind: c?.['kind'], label: c?.['label'], status: c?.['status'], meta: c?.['meta'] }, { kind: 'httpAuth', label: 'Orders API', status: 'ok', meta: { headerName: 'X-Api-Key' } });
  const onDisk = await readFile(join(dir, 'whatsapp-connectors-brandbasket.json'), 'utf8');
  assert.ok(!onDisk.includes('TOP-SECRET'), 'the secret is not on disk in the clear');
  assert.match(onDisk, /"secret":"v1\./);
  await ok('brandbasket', { action: 'renameConnection', id: made['id'], label: 'Orders v2' });
  assert.equal(((await read('brandbasket'))['connections'] as Array<{ label: string }>)[0]?.label, 'Orders v2');
  assert.equal((await post('brandbasket', { action: 'renameConnection', id: 'nope', label: 'x' })).status, 404);
  assert.equal((await post('brandbasket', { action: 'renameConnection', id: made['id'], label: '  ' })).status, 400);
  await ok('brandbasket', { action: 'removeConnection', id: made['id'] });
  assert.deepEqual((await read('brandbasket'))['connections'], []);
  assert.equal((await post('brandbasket', { action: 'removeConnection', id: made['id'] })).status, 404);
});

test('a bad header name or value is refused, and without the server key nothing is saved', async () => {
  for (const bad of [{ headerName: 'Host', headerValue: 'x' }, { headerName: 'Bad Name', headerValue: 'x' }, { headerName: 'X-Key', headerValue: '' }, { headerName: 'X-Key', headerValue: 'a\r\nb: c' }, { headerName: 'X-Key', headerValue: 'x'.repeat(501) }, { headerName: '', headerValue: 'x' }]) {
    assert.equal((await post('brandbasket', { action: 'addHttpAuth', label: 'L', ...bad })).status, 400, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal((await post('brandbasket', { action: 'addHttpAuth', label: '', headerName: 'X-Key', headerValue: 'v' })).status, 400);
  const key = process.env['CHANNEL_KEY'];
  delete process.env['CHANNEL_KEY'];
  assert.equal((await post('brandbasket', { action: 'addHttpAuth', label: 'L', headerName: 'X-Key', headerValue: 'v' })).status, 503);
  process.env['CHANNEL_KEY'] = key;
  assert.deepEqual((await read('brandbasket'))['connections'], []);
});

test('at most twenty connections for a client', async () => {
  for (let i = 0; i < 20; i++) await ok('oyechats', { action: 'addHttpAuth', label: `k${i}`, headerName: 'X-Key', headerValue: 'v' });
  assert.equal((await post('oyechats', { action: 'addHttpAuth', label: 'one more', headerName: 'X-Key', headerValue: 'v' })).status, 409);
  for (const c of (await read('oyechats'))['connections'] as Array<{ id: string }>) await ok('oyechats', { action: 'removeConnection', id: c.id });
});

test('the Google address asks for the right things, keeps the verifier here, and a sign-in is only possible with the keys set', async () => {
  const { url } = await ok('brandbasket', { action: 'googleSheetsConnectUrl' });
  const u = new URL(url);
  assert.equal(u.searchParams.get('redirect_uri'), 'https://social.example.com/publisher/api/whatsapp-google-callback');
  assert.equal(u.searchParams.get('client_id'), 'cid');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(!url.includes('csecret') && !url.includes('code_verifier'));
  const kept = await loadConnectors('brandbasket');
  assert.equal(kept.file.pending.length >= 1, true);
  assert.match(kept.file.pending.at(-1)?.verifier ?? '', /^v1\./, 'the verifier is encrypted');
  const saved = process.env['GOOGLE_CLIENT_ID'];
  delete process.env['GOOGLE_CLIENT_ID'];
  assert.equal((await post('brandbasket', { action: 'googleSheetsConnectUrl' })).status, 503);
  process.env['GOOGLE_CLIENT_ID'] = saved;
  assert.equal((await post('brandbasket', { action: 'googleSheetsConnectUrl', connectionId: 'nope' })).status, 404);
});

test('the callback is a public GET route', () => {
  assert.equal(matchRoute('GET', '/api/whatsapp-google-callback').kind, 'ok');
  assert.equal(matchRoute('POST', '/api/whatsapp-google-callback').kind, 'method-not-allowed');
});

test('connecting Google saves the refresh token encrypted with the account email, and sends the person back to the dashboard', async () => {
  const { url } = await ok('brandbasket', { action: 'googleSheetsConnectUrl' });
  const back = await callbackOf(await consentFor(url));
  assert.equal(back.status, 302);
  assert.equal(back.headers.get('location'), 'https://social.example.com/#/whatsapp/connectors/brandbasket/connected');
  const list = (await read('brandbasket'))['connections'] as Array<Record<string, any>>;
  const g = list.find((c) => c['kind'] === 'googleSheets');
  assert.deepEqual({ label: g?.['label'], status: g?.['status'], meta: g?.['meta'] }, { label: 'owner@example.com', status: 'ok', meta: { email: 'owner@example.com' } });
  const onDisk = await readFile(join(dir, 'whatsapp-connectors-brandbasket.json'), 'utf8');
  assert.ok(!onDisk.includes('fake-refresh-token'));
  assert.ok(!JSON.stringify(list).includes('fake-refresh-token'));
  // Connecting the same account again does not make a second connection.
  await connectGoogle('brandbasket');
  assert.equal(((await read('brandbasket'))['connections'] as Array<{ kind: string }>).filter((c) => c.kind === 'googleSheets').length, 1);
});

test('the same sign-in cannot be used twice', async () => {
  const { url } = await ok('brandbasket', { action: 'googleSheetsConnectUrl' });
  const location = await consentFor(url);
  assert.equal(resultOf(await callbackOf(location)), 'connected');
  assert.equal(resultOf(await callbackOf(location)), 'expired');
});

test('a state that was changed, made up, from another client or out of time is not accepted', async () => {
  const { url } = await ok('brandbasket', { action: 'googleSheetsConnectUrl' });
  const location = new URL(await consentFor(url));
  const state = location.searchParams.get('state') ?? '';
  const [payload, mac] = state.split('.') as [string, string];
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), b: 'oyechats' })).toString('base64url');
  for (const bad of [`${forged}.${mac}`, `${payload}.${mac}x`, 'junk', '']) {
    const tampered = new URL(location);
    tampered.searchParams.set('state', bad);
    const answer = await callbackOf(tampered.toString());
    assert.equal(answer.status, 400, bad);
    assert.equal(answer.headers.get('location'), null);
  }
  assert.equal(((await read('oyechats'))['connections'] as unknown[]).length, 0, 'nothing was connected to the other client');
  // A state signed for another client does not find this client's waiting sign-in, even with a good signature.
  const { signState } = await import('./whatsapp-connect-state.ts');
  const nonce = JSON.parse(Buffer.from(payload, 'base64url').toString()).n as string;
  const crossed = new URL(location);
  crossed.searchParams.set('state', signState({ brand: 'oyechats', nonce }, parseKey('07'.repeat(32)), Date.now()));
  assert.equal(resultOf(await callbackOf(crossed.toString())), 'expired');
  assert.equal(((await read('oyechats'))['connections'] as unknown[]).length, 0);
  assert.equal(resultOf(await callbackOf(location.toString())), 'connected', 'the real one still works afterwards');
});

test('an old sign-in is refused as expired, and one that Google refused or cancelled says so', async () => {
  const { url } = await ok('brandbasket', { action: 'googleSheetsConnectUrl' });
  const location = await consentFor(url);
  const real = Date.now.bind(Date);
  const late = mock.method(Date, 'now', () => real() + 11 * 60_000);
  try {
    const answer = await callbackOf(location);
    assert.equal(answer.status, 400, 'the signature itself has run out');
  } finally {
    late.mock.restore();
  }
  const second = new URL(await consentFor((await ok('brandbasket', { action: 'googleSheetsConnectUrl' }))['url']));
  second.searchParams.delete('code');
  second.searchParams.set('error', 'access_denied');
  assert.equal(resultOf(await callbackOf(second.toString())), 'denied');
  const third = new URL(await consentFor((await ok('brandbasket', { action: 'googleSheetsConnectUrl' }))['url']));
  third.searchParams.delete('code');
  assert.equal(resultOf(await callbackOf(third.toString())), 'failed');
});

test('an account that did not give the drive.file permission is refused and nothing is saved', async () => {
  const narrow = await startFakeSheets({ grantedScope: 'openid https://www.googleapis.com/auth/userinfo.email' , email: 'narrow@example.com' });
  const saved = { token: process.env['GOOGLE_TOKEN_URL'], auth: process.env['GOOGLE_AUTHORIZE_URL'], info: process.env['GOOGLE_USERINFO_URL'] };
  process.env['GOOGLE_TOKEN_URL'] = `${narrow.base}/token`;
  process.env['GOOGLE_AUTHORIZE_URL'] = `${narrow.base}/o/oauth2/v2/auth`;
  process.env['GOOGLE_USERINFO_URL'] = `${narrow.base}/userinfo`;
  try {
    const { url } = await ok('oyechats', { action: 'googleSheetsConnectUrl' });
    assert.equal(resultOf(await callbackOf(await consentFor(url))), 'scope');
    assert.deepEqual((await read('oyechats'))['connections'], []);
  } finally {
    process.env['GOOGLE_TOKEN_URL'] = saved.token;
    process.env['GOOGLE_AUTHORIZE_URL'] = saved.auth;
    process.env['GOOGLE_USERINFO_URL'] = saved.info;
    await narrow.close();
  }
});

test('reconnecting a connection gives it a fresh secret and brings it back to ok', async () => {
  const id = (((await read('brandbasket'))['connections'] as Array<{ id: string; kind: string }>).find((c) => c.kind === 'googleSheets') as { id: string }).id;
  const { changeConnectors } = await import('./whatsapp-connectors-store.ts');
  const { markNeedsReconnect } = await import('./whatsapp-connectors.ts');
  await changeConnectors('brandbasket', (file) => ({ file: markNeedsReconnect(file, id), extra: null }));
  assert.equal(((await read('brandbasket'))['connections'] as Array<{ id: string; status: string }>).find((c) => c.id === id)?.status, 'needsReconnect');
  assert.equal(await connectGoogle('brandbasket', id), id);
  assert.equal(((await read('brandbasket'))['connections'] as Array<{ id: string; status: string }>).find((c) => c.id === id)?.status, 'ok');
});

test('a sheet is created for the connected account and comes back with its id, address and tab; another client cannot use the connection', async () => {
  clearTokenCache();
  const id = await connectGoogle('brandbasket');
  const made = await ok('brandbasket', { action: 'createSheet', connectionId: id, title: 'Leads', headers: ['Name', 'Phone', 'City'] });
  assert.match(made['id'], /^fakeSheet/);
  assert.match(made['url'], /^https:\/\/docs\.google\.com\//);
  assert.equal(made['sheet'], 'Sheet1');
  assert.equal((await post('oyechats', { action: 'createSheet', connectionId: id, title: 'Leads', headers: ['Name'] })).status, 404, 'another client cannot use this connection');
  for (const bad of [{ title: '', headers: ['a'] }, { title: 't', headers: [] }, { title: 't', headers: Array.from({ length: 21 }, () => 'a') }, { title: 't', headers: ['a', ''] }, { title: 't', headers: [1] }, { title: 'x'.repeat(101), headers: ['a'] }]) {
    assert.equal((await post('brandbasket', { action: 'createSheet', connectionId: id, ...bad })).status, 400, JSON.stringify(bad).slice(0, 50));
  }
  assert.equal((await post('brandbasket', { action: 'createSheet', connectionId: 'nope', title: 't', headers: ['a'] })).status, 404);
});

test('removing a connection is refused, naming the flows, while a flow uses it', async () => {
  const header = (await ok('brandbasket', { action: 'addHttpAuth', label: 'Used', headerName: 'X-Api-Key', headerValue: 'v' }))['id'] as string;
  const flowId = (await ok('brandbasket', { action: 'createFlowGraph', name: 'Uses the header' }))['id'] as string;
  await ok('brandbasket', { action: 'saveFlowGraph', id: flowId, name: 'Uses the header', trigger: null, nodes: [{ id: 'start', type: 'start', x: 0, y: 0, config: {} }, { id: 'h', type: 'httpRequest', x: 10, y: 0, config: { method: 'GET', url: 'https://api.example.com/', connectionId: header } }], edges: [{ from: 'start', fromPort: 'next', to: 'h' }] });
  const refused = await post('brandbasket', { action: 'removeConnection', id: header });
  assert.equal(refused.status, 409);
  const body = (await refused.json()) as { error: string; problems: string[] };
  assert.deepEqual(body.problems, ['Uses the header']);
  assert.match(body.error, /Uses the header/);
  assert.equal(((await read('brandbasket'))['connections'] as Array<{ id: string }>).some((c) => c.id === header), true, 'still there');
  await ok('brandbasket', { action: 'deleteFlowGraph', id: flowId });
  await ok('brandbasket', { action: 'removeConnection', id: header });
});

const node = (id: string, type: string, x: number, config: Record<string, unknown> = {}) => ({ id, type, x, y: 100, config });
/** Makes a flow live without the publish check, only for a test whose web target is a plain-http server on this machine (the check, rightly, wants https). */
async function goLive(id: string): Promise<void> {
  const { changeCrm } = await import('../api/whatsapp-crm.ts');
  await changeCrm('brandbasket', (crm) => ({ crm: { ...crm, flowGraphs: (crm.flowGraphs ?? []).map((f) => (f.id === id ? { ...f, status: 'active' as const } : f)) }, extra: null }));
}

test('publishing checks the connections: another client’s, a missing one and one that needs reconnecting stop it', async () => {
  const mine = (await ok('brandbasket', { action: 'addHttpAuth', label: 'Mine', headerName: 'X-Key', headerValue: 'v' }))['id'] as string;
  const theirs = (await ok('oyechats', { action: 'addHttpAuth', label: 'Theirs', headerName: 'X-Key', headerValue: 'v' }))['id'] as string;
  const flowId = (await ok('brandbasket', { action: 'createFlowGraph', name: 'Check' }))['id'] as string;
  const save = (connectionId: string) => ok('brandbasket', { action: 'saveFlowGraph', id: flowId, name: 'Check', trigger: { type: 'keywords', keywords: ['go'] }, nodes: [node('start', 'start', 0), node('h', 'httpRequest', 10, { method: 'GET', url: 'https://api.example.com/x', connectionId })], edges: [{ from: 'start', fromPort: 'next', to: 'h' }] });
  await save(theirs);
  const refused = await post('brandbasket', { action: 'publishFlowGraph', id: flowId });
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { problems: string[] }).problems.join(' '), /does not exist any more/);
  await save(mine);
  await ok('brandbasket', { action: 'publishFlowGraph', id: flowId });
  await ok('brandbasket', { action: 'unpublishFlowGraph', id: flowId });
  // A Google connection that needs reconnecting.
  const google = await connectGoogle('brandbasket');
  const { changeConnectors } = await import('./whatsapp-connectors-store.ts');
  const { markNeedsReconnect } = await import('./whatsapp-connectors.ts');
  await changeConnectors('brandbasket', (file) => ({ file: markNeedsReconnect(file, google), extra: null }));
  await ok('brandbasket', { action: 'saveFlowGraph', id: flowId, name: 'Check', trigger: { type: 'keywords', keywords: ['go'] }, nodes: [node('start', 'start', 0), node('a', 'sheetsAddRow', 10, { connectionId: google, spreadsheetId: 'SHEET12345', sheet: 'Sheet1', values: ['x'] })], edges: [{ from: 'start', fromPort: 'next', to: 'a' }] });
  const stopped = await post('brandbasket', { action: 'publishFlowGraph', id: flowId });
  assert.equal(stopped.status, 409);
  assert.match(((await stopped.json()) as { problems: string[] }).problems.join(' '), /connected again/);
  assert.match(((await ok('brandbasket', { action: 'validateFlowGraph', id: flowId }))['problems'] as string[]).join(' '), /connected again/);
  await ok('brandbasket', { action: 'deleteFlowGraph', id: flowId });
});

/* ───────── a whole conversation through the flows ───────── */

let metaCalls: Array<{ to: string; text: string; auth: string | null }> = [];
let counter = 0;
const fakeMeta = () =>
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(fake.base)) return realFetch(input, init);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    metaCalls.push({ to: body?.to, text: body?.text?.body ?? '', auth: new Headers(init?.headers).get('authorization') });
    return Response.json({ messages: [{ id: `wamid.c-${++counter}` }] });
  });
const message = (from: string, text: string, phoneNumberId = '111222333') => ({ id: `in-${++counter}`, from, name: 'Asha Rao', type: 'text', text, at: new Date().toISOString(), phoneNumberId });
const said = (to: string): string[] => metaCalls.filter((c) => c.to === to).map((c) => c.text);

test('a conversation runs a web request, adds a row, finds it again, and a bad address takes the failed exit', async () => {
  clearTokenCache();
  const google = await connectGoogle('brandbasket');
  const sheet = await ok('brandbasket', { action: 'createSheet', connectionId: google, title: 'Orders', headers: ['Name', 'Phone', 'Status'] });
  const header = (await ok('brandbasket', { action: 'addHttpAuth', label: 'Shop key', headerName: 'X-Api-Key', headerValue: 'SHOP-SECRET-123' }))['id'] as string;
  const flowId = (await ok('brandbasket', { action: 'createFlowGraph', name: 'Order status' }))['id'] as string;
  const sheetBase = { connectionId: google, spreadsheetId: sheet['id'], sheet: 'Sheet1' };
  await ok('brandbasket', {
    action: 'saveFlowGraph',
    id: flowId,
    name: 'Order status',
    trigger: { type: 'keywords', keywords: ['status'] },
    nodes: [
      node('start', 'start', 0),
      node('ask', 'askText', 100, { question: 'Your name?', variable: 'who', retryText: '' }),
      node('web', 'httpRequest', 200, { method: 'GET', url: `${targetBase}/orders/{{who}}?by=flow`, connectionId: header, saveAs: [{ variable: 'status', path: 'data.status' }, { variable: 'eta', path: 'data.eta' }] }),
      node('row', 'sheetsAddRow', 300, { ...sheetBase, values: ['{{who}}', '{{phone}}', '{{status}}'] }),
      node('find', 'sheetsLookup', 400, { ...sheetBase, column: 'B', value: '{{phone}}', returns: [{ variable: 'saved', column: 'C' }] }),
      node('good', 'sendText', 500, { text: 'Hi {{who}}: {{status}} in {{eta}}, we kept {{saved}}.' }),
      node('lost', 'sendText', 500, { text: 'Not kept.' }),
      node('bad', 'sendText', 500, { text: 'Sorry, we could not check.' }),
    ],
    edges: [
      { from: 'start', fromPort: 'next', to: 'ask' },
      { from: 'ask', fromPort: 'success', to: 'web' },
      { from: 'web', fromPort: 'success', to: 'row' },
      { from: 'web', fromPort: 'failed', to: 'bad' },
      { from: 'row', fromPort: 'success', to: 'find' },
      { from: 'row', fromPort: 'failed', to: 'bad' },
      { from: 'find', fromPort: 'found', to: 'good' },
      { from: 'find', fromPort: 'notFound', to: 'lost' },
      { from: 'find', fromPort: 'failed', to: 'bad' },
    ],
  });
  await goLive(flowId);
  metaCalls = [];
  targetSeen.length = 0;
  const logged: string[] = [];
  const meta = fakeMeta();
  const logs = mock.method(console, 'error', (...args: unknown[]) => void logged.push(args.map(String).join(' ')));
  try {
    await onIncoming([message('919800000031', 'status')], Date.now());
    assert.deepEqual(said('919800000031'), ['Your name?']);
    await onIncoming([message('919800000031', 'Asha')], Date.now());
    assert.deepEqual(said('919800000031'), ['Your name?', 'Hi Asha: shipped in 2 days, we kept shipped.']);
    assert.deepEqual(targetSeen, [{ url: '/orders/Asha?by=flow', auth: 'SHOP-SECRET-123', method: 'GET' }], 'the saved header was added by us');
    const state = (await (await realFetch(`${fake.base}/__state`)).json()) as { sheets: Array<{ id: string; tabs: Record<string, string[][]> }> };
    assert.deepEqual(state.sheets.find((s) => s.id === sheet['id'])?.tabs['Sheet1'], [['Name', 'Phone', 'Status'], ['Asha', '919800000031', 'shipped']]);
    assert.equal((await loadFlowSessions('brandbasket')).file.sessions.some((s) => s.contact === '919800000031'), false, 'the run finished');
    assert.ok(!JSON.stringify(metaCalls).includes('SHOP-SECRET') && !logged.join('\n').includes('SHOP-SECRET'));
    // A name that makes the address go somewhere it must not: the variable is encoded into the path, so it stays in the path.
    await onIncoming([message('919800000032', 'status')], Date.now());
    await onIncoming([message('919800000032', '../../admin?x=1#')], Date.now());
    assert.equal(targetSeen.at(-1)?.url, '/orders/..%2F..%2Fadmin%3Fx%3D1%23?by=flow');
  } finally {
    meta.mock.restore();
    logs.mock.restore();
  }
  await ok('brandbasket', { action: 'unpublishFlowGraph', id: flowId });
  await ok('brandbasket', { action: 'deleteFlowGraph', id: flowId });
});

test('a web request to an address that is not allowed takes the failed exit, the person is not marked failed, and the log has no address', async () => {
  const flowId = (await ok('brandbasket', { action: 'createFlowGraph', name: 'Blocked' }))['id'] as string;
  await ok('brandbasket', {
    action: 'saveFlowGraph',
    id: flowId,
    name: 'Blocked',
    trigger: { type: 'keywords', keywords: ['probe'] },
    nodes: [node('start', 'start', 0), node('web', 'httpRequest', 100, { method: 'GET', url: 'https://169.254.169.254/latest/meta-data/?token=URLSECRET' }), node('ok', 'sendText', 200, { text: 'went through' }), node('bad', 'sendText', 200, { text: 'could not reach it' })],
    edges: [{ from: 'start', fromPort: 'next', to: 'web' }, { from: 'web', fromPort: 'success', to: 'ok' }, { from: 'web', fromPort: 'failed', to: 'bad' }],
  });
  assert.match(((await post('brandbasket', { action: 'publishFlowGraph', id: flowId }).then((r) => r.json())) as { problems: string[] }).problems.join(' '), /not allowed/, 'the publish check already says so');
  await goLive(flowId);
  metaCalls = [];
  const logged: string[] = [];
  const meta = fakeMeta();
  const logs = mock.method(console, 'error', (...args: unknown[]) => void logged.push(args.map(String).join(' ')));
  try {
    await onIncoming([message('919800000041', 'probe')], Date.now());
    assert.deepEqual(said('919800000041'), ['could not reach it']);
    assert.match(logged.join('\n'), /failed exit: That address is not allowed/);
    assert.ok(!/169\.254|URLSECRET/.test(logged.join('\n')), 'the address and its query are not logged');
  } finally {
    meta.mock.restore();
    logs.mock.restore();
  }
  await ok('brandbasket', { action: 'unpublishFlowGraph', id: flowId });
  await ok('brandbasket', { action: 'deleteFlowGraph', id: flowId });
});

test('a sign-in started with a return address ends there, with the result; one without it ends on the dashboard as before', async () => {
  const { url } = await ok('brandbasket', { action: 'googleSheetsConnectUrl', returnUrl: 'https://app.example.test/social?tab=whatsapp' });
  const back = await callbackOf(await consentFor(url));
  assert.equal(back.headers.get('location'), 'https://app.example.test/social?tab=whatsapp&whatsappSheets=connected');
  const plain = await ok('brandbasket', { action: 'googleSheetsConnectUrl' });
  assert.match((await callbackOf(await consentFor(plain.url))).headers.get('location') ?? '', /^https:\/\/social\.example\.com\/#\/whatsapp\/connectors\/brandbasket\/connected$/);
  const bad = await post('brandbasket', { action: 'googleSheetsConnectUrl', returnUrl: 'javascript:alert(1)' });
  assert.equal(bad.status, 400);
  assert.equal((await post('brandbasket', { action: 'googleSheetsConnectUrl', returnUrl: 'http://evil.example/x' })).status, 400, 'plain http only for this machine');
  assert.equal((await post('brandbasket', { action: 'googleSheetsConnectUrl', returnUrl: 'http://127.0.0.1:3198/whatsapp/connectors' })).status, 200, 'a product may register its own machine while it is being built');
});
