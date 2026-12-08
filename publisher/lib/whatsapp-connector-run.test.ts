import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { startFakeSheets, type FakeGoogle } from '../dev/fake-sheets.ts';

let dir = '';
let fake: FakeGoogle;
const KEY = '09'.repeat(32);
process.env['CHANNEL_KEY'] = KEY;
process.env['GOOGLE_CLIENT_ID'] = 'cid';
process.env['GOOGLE_CLIENT_SECRET'] = 'csecret';

const { runIo, newRunCounts, clearTokenCache, MAX_HTTP_PER_RUN } = await import('./whatsapp-connector-run.ts');
const { addConnection, markNeedsReconnect, findConnection } = await import('./whatsapp-connectors.ts');
const { saveConnectors, loadConnectors, saveConnectorUsage, loadConnectorUsage } = await import('./store.ts');
const { encrypt, parseKey } = await import('./crypto.ts');
const { realTransport } = await import('./whatsapp-net.ts');
const sheets = await import('./whatsapp-sheets.ts');
const { EMPTY_USAGE } = await import('./whatsapp-connector-usage.ts');
type Io = import('./whatsapp-flows.ts').FlowIo;

const NOW = Date.parse('2026-12-04T10:00:00Z');
const key = parseKey(KEY);

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'whatsapp-run-'));
  process.env['LOCAL_STORE_DIR'] = dir;
  fake = await startFakeSheets();
  process.env['GOOGLE_AUTHORIZE_URL'] = `${fake.base}/o/oauth2/v2/auth`;
  process.env['GOOGLE_TOKEN_URL'] = `${fake.base}/token`;
  process.env['GOOGLE_USERINFO_URL'] = `${fake.base}/userinfo`;
  process.env['GOOGLE_SHEETS_URL'] = fake.base;
});
after(async () => {
  await fake.close();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => {
  clearTokenCache();
  delete process.env['WHATSAPP_SHEETS_DAILY_CAP'];
});

async function connect(brand: string, kind: 'httpAuth' | 'googleSheets', secret: string, meta: Record<string, string>): Promise<string> {
  const { file, etag } = await loadConnectors(brand);
  const made = addConnection(file, { kind, label: 'c', secret: encrypt(secret, key), meta }, NOW);
  await saveConnectors(brand, made.file, etag);
  return made.connection.id;
}

/* ───────── web requests ───────── */

type Seen = { ip: string; host: string; path: string; headers: Record<string, string>; body: string | undefined; method: string };
function net(answer: { status?: number; contentType?: string; text?: string; truncated?: boolean } = {}, seen: Seen[] = [], resolve: () => Promise<string[]> = async () => ['93.184.216.34']) {
  return {
    resolve,
    allowLoopback: false,
    timeoutMs: 8000,
    maxBytes: 65_536,
    transport: async (target: { ip: string; host: string; path: string }, request: { method: string; headers: Record<string, string>; body?: string | undefined }) => {
      seen.push({ ip: target.ip, host: target.host, path: target.path, headers: request.headers, body: request.body, method: request.method });
      return { status: answer.status ?? 200, contentType: answer.contentType ?? 'application/json', text: answer.text ?? '{}', truncated: answer.truncated ?? false };
    },
  };
}
const http = (over: Partial<Extract<Io, { kind: 'http' }>> = {}): Io => ({ kind: 'http', nodeId: 'h', steps: 1, method: 'GET', url: 'https://api.example.com/x?token=URLSECRET', connectionId: '', saveAs: [], ...over });

test('a good web request takes the success exit and keeps the saved values', async () => {
  const seen: Seen[] = [];
  const out = await runIo('shop', http({ saveAs: [{ variable: 'id', path: 'data.id' }, { variable: 'first', path: 'items.0.name' }] }), newRunCounts(), NOW, { net: net({ text: '{"data":{"id":42},"items":[{"name":"A"}]}' }, seen) });
  assert.deepEqual(out, { port: 'success', vars: { id: '42', first: 'A' } });
  assert.equal(seen[0]?.headers['Content-Type'], undefined, 'a request with no body has no content type');
});

test('the saved header is added on our side, the body is sent, and the secret is in no answer or reason', async () => {
  const id = await connect('shop', 'httpAuth', 'Bearer TOPSECRET', { headerName: 'Authorization' });
  const seen: Seen[] = [];
  const out = await runIo('shop', http({ method: 'POST', body: '{"a":1}', connectionId: id }), newRunCounts(), NOW, { net: net({}, seen) });
  assert.equal(out.port, 'success');
  assert.equal(seen[0]?.headers['Authorization'], 'Bearer TOPSECRET');
  assert.equal(seen[0]?.headers['Content-Type'], 'application/json');
  assert.equal(seen[0]?.body, '{"a":1}');
  const bad = await runIo('shop', http({ connectionId: id }), newRunCounts(), NOW, { net: net({ status: 401, text: 'Bearer TOPSECRET rejected' }) });
  assert.equal(bad.port, 'failed');
  assert.ok(!JSON.stringify(bad).includes('TOPSECRET') && !JSON.stringify(bad).includes('URLSECRET') && !/example/.test(JSON.stringify(bad)), JSON.stringify(bad));
});

test('another status, a redirect, a body that is not JSON and an answer too long all take the failed exit with a plain reason', async () => {
  const run = (answer: Parameters<typeof net>[0], over: Partial<Extract<Io, { kind: 'http' }>> = {}) => runIo('shop', http(over), newRunCounts(), NOW, { net: net(answer) });
  assert.match((await run({ status: 500 })).reason ?? '', /status 500/);
  assert.match((await run({ status: 302 })).reason ?? '', /redirect/);
  const save = { saveAs: [{ variable: 'v', path: 'a' }] };
  assert.match((await run({ text: 'not json' }, save)).reason ?? '', /valid JSON/);
  assert.match((await run({ contentType: 'image/png', text: 'x' }, save)).reason ?? '', /not JSON or text/);
  assert.match((await run({ truncated: true, text: '{"a":' }, save)).reason ?? '', /too long/);
  assert.equal((await run({ contentType: 'image/png', text: 'x' })).port, 'success', 'with nothing to save the kind of answer does not matter');
  for (const status of [301, 307, 308, 400, 404, 199]) assert.equal((await run({ status })).port, 'failed', String(status));
});

test('a text answer that is JSON is read, and a missing path is an empty value', async () => {
  const out = await runIo('shop', http({ saveAs: [{ variable: 'v', path: 'a.b' }, { variable: 'w', path: 'nothing' }] }), newRunCounts(), NOW, { net: net({ contentType: 'text/plain; charset=utf-8', text: '{"a":{"b":"x"}}' }) });
  assert.deepEqual(out.vars, { v: 'x', w: '' });
});

test('the guard against our own network works through the whole step', async () => {
  for (const url of ['https://127.0.0.1/', 'https://169.254.169.254/latest/meta-data/', 'https://[::1]/', 'https://10.0.0.1/', 'http://example.com/', 'https://localhost/', 'https://example.com:8443/', 'https://u:p@example.com/']) {
    const out = await runIo('shop', http({ url }), newRunCounts(), NOW, { net: net() });
    assert.equal(out.port, 'failed', url);
    assert.match(out.reason ?? '', /not allowed|https|port|user name/, url);
  }
  const seen: Seen[] = [];
  const inside = await runIo('shop', http({ url: 'https://rebinding.example.com/' }), newRunCounts(), NOW, { net: net({}, seen, async () => ['10.1.1.1']) });
  assert.equal(inside.port, 'failed');
  assert.equal(seen.length, 0, 'nothing was sent');
  assert.equal((await runIo('shop', http({ url: null }), newRunCounts(), NOW, { net: net() })).port, 'failed');
});

test('at most five web requests in one run, and 300 a client in an hour', async () => {
  const counts = newRunCounts();
  for (let i = 0; i < MAX_HTTP_PER_RUN; i++) assert.equal((await runIo('cap-run', http(), counts, NOW, { net: net() })).port, 'success');
  const sixth = await runIo('cap-run', http(), counts, NOW, { net: net() });
  assert.equal(sixth.port, 'failed');
  assert.match(sixth.reason ?? '', /more than 5/);
  assert.equal((await runIo('cap-run', http(), newRunCounts(), NOW, { net: net() })).port, 'success', 'a new run starts again');
  await saveConnectorUsage('cap-hour', { ...EMPTY_USAGE, http: { hour: '2026-12-04T10', count: 300 } }, null);
  const over = await runIo('cap-hour', http(), newRunCounts(), NOW, { net: net() });
  assert.equal(over.port, 'failed');
  assert.match(over.reason ?? '', /hour/);
  assert.equal((await runIo('cap-hour', http(), newRunCounts(), NOW + 3_600_000, { net: net() })).port, 'success', 'the next hour is free');
});

test('a run that used up its time stops asking', async () => {
  const out = await runIo('shop', http(), newRunCounts(NOW), NOW, { net: net(), clock: () => NOW + 31_000 });
  assert.equal(out.port, 'failed');
  assert.match(out.reason ?? '', /time/);
});

test('a client can never use another client’s saved header', async () => {
  const mine = await connect('client-a', 'httpAuth', 'A-SECRET', { headerName: 'X-Api-Key' });
  const seen: Seen[] = [];
  const out = await runIo('client-b', http({ connectionId: mine }), newRunCounts(), NOW, { net: net({}, seen) });
  assert.equal(out.port, 'failed');
  assert.match(out.reason ?? '', /not available/);
  assert.equal(seen.length, 0);
  const usingSheets = await connect('client-a', 'googleSheets', 'fake-refresh-token', { email: 'a@b.co' });
  const asHeader = await runIo('client-a', http({ connectionId: usingSheets }), newRunCounts(), NOW, { net: net({}, seen) });
  assert.equal(asHeader.port, 'failed', 'a Google connection is not a header');
});

test('a connection whose secret cannot be read fails safely', async () => {
  const { file, etag } = await loadConnectors('broken');
  const made = addConnection(file, { kind: 'httpAuth', label: 'c', secret: 'v1.not.real.secret', meta: { headerName: 'X-Key' } }, NOW);
  await saveConnectors('broken', made.file, etag);
  assert.equal((await runIo('broken', http({ connectionId: made.connection.id }), newRunCounts(), NOW, { net: net() })).port, 'failed');
});

test('the real transport reaches a local server only under the test flag, and the answer is read', async () => {
  const { createServer } = await import('node:http');
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"data":{"status":"shipped"}}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as import('node:net').AddressInfo).port;
  try {
    const io = http({ url: `http://127.0.0.1:${port}/order`, saveAs: [{ variable: 'status', path: 'data.status' }] });
    const normal = await runIo('shop', io, newRunCounts(), NOW, { net: { resolve: async () => ['127.0.0.1'], transport: realTransport, allowLoopback: false, timeoutMs: 2000, maxBytes: 65_536 } });
    assert.equal(normal.port, 'failed');
    const allowed = await runIo('shop', io, newRunCounts(), NOW, { net: { resolve: async () => ['127.0.0.1'], transport: realTransport, allowLoopback: true, timeoutMs: 2000, maxBytes: 65_536 } });
    assert.deepEqual(allowed, { port: 'success', vars: { status: 'shipped' } });
  } finally {
    server.close();
  }
});

/* ───────── sheets ───────── */

const sheetIo = (kind: 'sheetsAppend' | 'sheetsLookup', over: Record<string, unknown>): Io => ({ kind, nodeId: 's', steps: 1, connectionId: '', spreadsheetId: '', sheet: 'Sheet1', ...(kind === 'sheetsAppend' ? { values: [] } : { column: 'A', value: '', returns: [] }), ...over }) as Io;
async function newSheet(brand: string): Promise<{ connection: string; sheet: string }> {
  const connection = await connect(brand, 'googleSheets', 'fake-refresh-token', { email: 'owner@example.com' });
  const pkce = sheets.newPkce();
  const url = sheets.sheetsAuthorizeUrl({ clientId: 'cid', redirectUri: 'https://x/cb', state: 's', challenge: pkce.challenge });
  const back = new URL((await fetch(url, { redirect: 'manual' })).headers.get('location') ?? '');
  const tokens = await sheets.exchangeSheetsCode({ clientId: 'cid', clientSecret: 'csecret' }, 'https://x/cb', back.searchParams.get('code') ?? '', pkce.verifier);
  const made = await sheets.createSpreadsheet(tokens.accessToken, 'Leads', ['Name', 'Phone', 'City']);
  return { connection, sheet: made.id };
}

test('a row is added, a row is found, and what is found comes back as variables', async () => {
  const { connection, sheet } = await newSheet('sheets-ok');
  const add = await runIo('sheets-ok', sheetIo('sheetsAppend', { connectionId: connection, spreadsheetId: sheet, values: ['Asha', '919800000001', 'Pune'] }), newRunCounts(), NOW);
  assert.deepEqual(add, { port: 'success', vars: {} });
  const hit = await runIo('sheets-ok', sheetIo('sheetsLookup', { connectionId: connection, spreadsheetId: sheet, column: 'B', value: '919800000001', returns: [{ variable: 'city', column: 'C' }] }), newRunCounts(), NOW);
  assert.deepEqual(hit, { port: 'found', vars: { city: 'Pune' } });
  const miss = await runIo('sheets-ok', sheetIo('sheetsLookup', { connectionId: connection, spreadsheetId: sheet, column: 'B', value: 'nobody', returns: [{ variable: 'city', column: 'C' }] }), newRunCounts(), NOW);
  assert.equal(miss.port, 'notFound');
});

test('the access token is kept, so two steps ask Google for it once', async () => {
  const { connection, sheet } = await newSheet('sheets-token');
  const before = fake.state.tokenRequests.filter((t) => t['grant_type'] === 'refresh_token').length;
  for (let i = 0; i < 3; i++) await runIo('sheets-token', sheetIo('sheetsAppend', { connectionId: connection, spreadsheetId: sheet, values: [String(i)] }), newRunCounts(), NOW);
  assert.equal(fake.state.tokenRequests.filter((t) => t['grant_type'] === 'refresh_token').length - before, 1);
});

test('a cell that looks like a formula is written as text through the whole step', async () => {
  const { connection, sheet } = await newSheet('sheets-formula');
  await runIo('sheets-formula', sheetIo('sheetsAppend', { connectionId: connection, spreadsheetId: sheet, values: ['=1+1', '+5', '-2', '@x', 'ok'] }), newRunCounts(), NOW);
  const state = (await (await fetch(`${fake.base}/__state`)).json()) as { sheets: Array<{ id: string; tabs: Record<string, string[][]> }> };
  assert.deepEqual(state.sheets.find((s) => s.id === sheet)?.tabs['Sheet1']?.[1], ["'=1+1", "'+5", "'-2", "'@x", 'ok']);
});

test('a sheet that was not made here, or is not there, fails with the plain sentence', async () => {
  const { connection } = await newSheet('sheets-foreign');
  await fetch(`${fake.base}/__seed`, { method: 'POST', body: JSON.stringify({ id: 'foreignSheet0001' }) });
  for (const id of ['foreignSheet0001', 'notThereAtAll001']) {
    const out = await runIo('sheets-foreign', sheetIo('sheetsAppend', { connectionId: connection, spreadsheetId: id, values: ['x'] }), newRunCounts(), NOW);
    assert.equal(out.port, 'failed');
    assert.equal(out.reason, sheets.ONLY_CREATED_HERE);
  }
});

test('when Google withdrew the access the connection is marked and the step fails; later steps say so at once', async () => {
  const { connection, sheet } = await newSheet('sheets-revoked');
  const gone = await startFakeSheets();
  const saved = { ...process.env };
  process.env['GOOGLE_TOKEN_URL'] = `${gone.base}/token`;
  try {
    await fetch(`${gone.base}/__revoke`, { method: 'POST' });
    const out = await runIo('sheets-revoked', sheetIo('sheetsAppend', { connectionId: connection, spreadsheetId: sheet, values: ['x'] }), newRunCounts(), NOW);
    assert.equal(out.port, 'failed');
    assert.match(out.reason ?? '', /connected again/);
    const { file } = await loadConnectors('sheets-revoked');
    assert.equal(findConnection(file, connection)?.status, 'needsReconnect');
    const calls = gone.state.tokenRequests.length;
    const again = await runIo('sheets-revoked', sheetIo('sheetsAppend', { connectionId: connection, spreadsheetId: sheet, values: ['x'] }), newRunCounts(), NOW);
    assert.match(again.reason ?? '', /connected again/);
    assert.equal(gone.state.tokenRequests.length, calls, 'Google is not asked again for a connection that needs reconnecting');
  } finally {
    process.env['GOOGLE_TOKEN_URL'] = saved['GOOGLE_TOKEN_URL'];
    await gone.close();
  }
});

test('a client cannot use another client’s Google connection, and a header is not one', async () => {
  const { connection, sheet } = await newSheet('sheets-a');
  const out = await runIo('sheets-b', sheetIo('sheetsAppend', { connectionId: connection, spreadsheetId: sheet, values: ['x'] }), newRunCounts(), NOW);
  assert.equal(out.port, 'failed');
  assert.match(out.reason ?? '', /not available/);
  const header = await connect('sheets-a', 'httpAuth', 'k', { headerName: 'X-Key' });
  assert.equal((await runIo('sheets-a', sheetIo('sheetsAppend', { connectionId: header, spreadsheetId: sheet, values: ['x'] }), newRunCounts(), NOW)).port, 'failed');
});

test('rows are limited per client per day', async () => {
  process.env['WHATSAPP_SHEETS_DAILY_CAP'] = '2';
  const { connection, sheet } = await newSheet('sheets-cap');
  const add = () => runIo('sheets-cap', sheetIo('sheetsAppend', { connectionId: connection, spreadsheetId: sheet, values: ['x'] }), newRunCounts(), NOW);
  assert.equal((await add()).port, 'success');
  assert.equal((await add()).port, 'success');
  const third = await add();
  assert.equal(third.port, 'failed');
  assert.match(third.reason ?? '', /today/);
  assert.equal((await loadConnectorUsage('sheets-cap')).file.rows.count, 2);
  assert.equal((await runIo('sheets-cap', sheetIo('sheetsAppend', { connectionId: connection, spreadsheetId: sheet, values: ['x'] }), newRunCounts(), NOW + 86_400_000)).port, 'success');
});

test('a connection that needs reconnecting, or no Google keys on the server, fails without calling Google', async () => {
  const { connection, sheet } = await newSheet('sheets-flag');
  const { file, etag } = await loadConnectors('sheets-flag');
  await saveConnectors('sheets-flag', markNeedsReconnect(file, connection), etag);
  const calls = fake.state.sheetCalls.length;
  const out = await runIo('sheets-flag', sheetIo('sheetsAppend', { connectionId: connection, spreadsheetId: sheet, values: ['x'] }), newRunCounts(), NOW);
  assert.match(out.reason ?? '', /connected again/);
  assert.equal(fake.state.sheetCalls.length, calls);
  const none = await runIo('sheets-flag', sheetIo('sheetsAppend', { connectionId: connection, spreadsheetId: sheet, values: ['x'] }), newRunCounts(), NOW, { app: null });
  assert.match(none.reason ?? '', /not set up/);
});
