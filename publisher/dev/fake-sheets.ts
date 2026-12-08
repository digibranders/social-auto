/**
 * A pretend Google for the WhatsApp Google Sheets connection: the sign-in (with PKCE and a refresh token), the account's email and the
 * parts of the Sheets v4 API the flows use (create, append, read a range, read several ranges). It proves OUR side is built right; it cannot
 * prove Google accepts it. Like Google with the drive.file scope, it lets the app touch only the spreadsheets that the app itself created:
 * anything else answers 403.
 *
 *   node --import ./dev/resolver.ts dev/fake-sheets.ts     (listens on 127.0.0.1:4060, or FAKE_SHEETS_PORT)
 *   point the publisher at it with GOOGLE_AUTHORIZE_URL=<base>/o/oauth2/v2/auth GOOGLE_TOKEN_URL=<base>/token
 *   GOOGLE_USERINFO_URL=<base>/userinfo GOOGLE_SHEETS_URL=<base>
 *   GET /__state shows what it holds; POST /__revoke makes every refresh token stop working; POST /__seed {"id"} adds a sheet the app did not create.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';

export interface FakeOptions {
  port?: number;
  /** What the token answer says was granted; by default exactly what was asked for. */
  grantedScope?: string;
  /** Leave the refresh token out, as Google does when the person had already agreed before. */
  noRefreshToken?: boolean;
  email?: string;
}

interface Tab {
  rows: string[][];
}
interface Sheet {
  title: string;
  owned: boolean;
  tabs: Map<string, Tab>;
}

export interface FakeState {
  authorizeRequests: Array<Record<string, string>>;
  tokenRequests: Array<Record<string, string>>;
  sheetCalls: Array<{ method: string; path: string; query: Record<string, string>; body: unknown }>;
  sheets: Map<string, Sheet>;
  revoked: boolean;
}

export interface FakeGoogle {
  base: string;
  state: FakeState;
  options: FakeOptions;
  close(): Promise<void>;
}

const REQUIRED_SCOPES = ['openid', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile', 'https://www.googleapis.com/auth/drive.file'];

const b64url = (buffer: Buffer): string => buffer.toString('base64url');

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, data?: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(data === undefined ? undefined : JSON.stringify(data));
}

const columnNumber = (letters: string): number => [...letters.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);

/** "'My tab'!B1:C5" or "Sheet1!A:A" into the tab and the box of cells. */
function parseRange(range: string): { tab: string; c1: number; c2: number; r1: number; r2: number } | null {
  const bang = range.lastIndexOf('!');
  if (bang < 0) return null;
  let tab = range.slice(0, bang);
  if (tab.startsWith("'") && tab.endsWith("'")) tab = tab.slice(1, -1).replace(/''/g, "'");
  const match = /^([A-Za-z]{1,3})(\d*)(?::([A-Za-z]{1,3})(\d*))?$/.exec(range.slice(bang + 1));
  if (!match) return null;
  const [, firstColumn = '', firstRow = '', lastColumn = '', lastRow = ''] = match;
  const c1 = columnNumber(firstColumn);
  const c2 = lastColumn ? columnNumber(lastColumn) : c1;
  const r1 = firstRow ? Number(firstRow) : 1;
  const r2 = lastRow ? Number(lastRow) : lastColumn || !firstRow ? Number.MAX_SAFE_INTEGER : r1;
  return { tab, c1, c2, r1, r2 };
}

export async function startFakeSheets(options: FakeOptions = {}): Promise<FakeGoogle> {
  const state: FakeState = { authorizeRequests: [], tokenRequests: [], sheetCalls: [], sheets: new Map(), revoked: false };
  const codes = new Map<string, { challenge: string; scope: string }>();
  const accessTokens = new Set<string>();
  let counter = 0;
  const email = options.email ?? 'owner@example.com';
  let base = '';

  const authorized = (req: IncomingMessage): boolean => accessTokens.has((req.headers.authorization ?? '').replace(/^Bearer /, ''));
  const find = (id: string, res: ServerResponse): Sheet | null => {
    const sheet = state.sheets.get(id);
    if (!sheet) {
      send(res, 404, { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } });
      return null;
    }
    if (!sheet.owned) {
      send(res, 403, { error: { code: 403, message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } });
      return null;
    }
    return sheet;
  };
  const read = (sheet: Sheet, range: string): { range: string; values?: string[][] } | null => {
    const parsed = parseRange(range);
    const tab = parsed ? sheet.tabs.get(parsed.tab) : undefined;
    if (!parsed || !tab) return null;
    const out: string[][] = [];
    for (let r = parsed.r1; r <= Math.min(parsed.r2, tab.rows.length); r++) {
      const row = tab.rows[r - 1] ?? [];
      const cells = row.slice(parsed.c1 - 1, parsed.c2);
      while (cells.length && cells[cells.length - 1] === '') cells.pop();
      out.push(cells);
    }
    while (out.length && out[out.length - 1]?.length === 0) out.pop();
    return { range, ...(out.length ? { values: out } : {}) };
  };

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const route = `${req.method} ${url.pathname}`;
    try {
      if (route === 'GET /__state') return send(res, 200, { sheets: [...state.sheets].map(([id, s]) => ({ id, title: s.title, owned: s.owned, tabs: Object.fromEntries([...s.tabs].map(([n, t]) => [n, t.rows])) })), tokenRequests: state.tokenRequests.length, authorizeRequests: state.authorizeRequests.length });
      if (route === 'POST /__revoke') {
        state.revoked = true;
        return send(res, 200, { ok: true });
      }
      if (route === 'POST /__seed') {
        const id = (JSON.parse(await readBody(req)) as { id: string }).id;
        state.sheets.set(id, { title: 'Not made here', owned: false, tabs: new Map([['Sheet1', { rows: [['secret']] }]]) });
        return send(res, 200, { ok: true });
      }
      if (route === 'GET /o/oauth2/v2/auth') {
        const q = Object.fromEntries(url.searchParams);
        state.authorizeRequests.push(q);
        const scopes = (q['scope'] ?? '').split(' ');
        if (!q['redirect_uri'] || !q['state'] || !q['client_id']) return send(res, 400, { error: 'invalid_request' });
        if (q['access_type'] !== 'offline') return send(res, 400, { error: 'refresh token needs access_type=offline' });
        if (q['code_challenge_method'] !== 'S256' || !q['code_challenge']) return send(res, 400, { error: 'PKCE with S256 is required' });
        if (scopes.length !== REQUIRED_SCOPES.length || !REQUIRED_SCOPES.every((s) => scopes.includes(s))) return send(res, 400, { error: 'invalid_scope', scopes });
        const code = `fake-code-${(counter += 1)}`;
        codes.set(code, { challenge: q['code_challenge'], scope: q['scope'] ?? '' });
        const back = new URL(q['redirect_uri']);
        back.searchParams.set('code', code);
        back.searchParams.set('state', q['state']);
        res.writeHead(302, { location: back.toString() });
        return void res.end();
      }
      if (route === 'POST /token') {
        const form = Object.fromEntries(new URLSearchParams(await readBody(req)));
        state.tokenRequests.push({ ...form, client_secret: form['client_secret'] ? 'present' : '' });
        if (!form['client_secret'] || !form['client_id']) return send(res, 401, { error: 'invalid_client' });
        const access = `fake-access-${(counter += 1)}`;
        if (form['grant_type'] === 'authorization_code') {
          const issued = codes.get(form['code'] ?? '');
          codes.delete(form['code'] ?? '');
          if (!issued || !form['redirect_uri']) return send(res, 400, { error: 'invalid_grant', error_description: 'Bad Request' });
          if (b64url(createHash('sha256').update(form['code_verifier'] ?? '').digest()) !== issued.challenge) return send(res, 400, { error: 'invalid_grant', error_description: 'Invalid code verifier.' });
          accessTokens.add(access);
          return send(res, 200, { access_token: access, expires_in: 3599, scope: options.grantedScope ?? issued.scope, token_type: 'Bearer', ...(options.noRefreshToken ? {} : { refresh_token: 'fake-refresh-token' }) });
        }
        if (form['grant_type'] === 'refresh_token' && form['refresh_token'] === 'fake-refresh-token' && !state.revoked) {
          accessTokens.add(access);
          return send(res, 200, { access_token: access, expires_in: 3599, token_type: 'Bearer' });
        }
        return send(res, 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      }
      if (route === 'GET /userinfo') return authorized(req) ? send(res, 200, { sub: '123', email, email_verified: true, name: 'Owner' }) : send(res, 401, { error: 'invalid_token' });

      // The Sheets API.
      if (!url.pathname.startsWith('/v4/spreadsheets')) return send(res, 404, { error: 'not here' });
      if (!authorized(req)) return send(res, 401, { error: { code: 401, message: 'Request had invalid authentication credentials.', status: 'UNAUTHENTICATED' } });
      const text = req.method === 'POST' || req.method === 'PUT' ? await readBody(req) : '';
      const body: unknown = text ? JSON.parse(text) : null;
      state.sheetCalls.push({ method: req.method ?? '', path: url.pathname, query: Object.fromEntries(url.searchParams), body });

      if (route === 'POST /v4/spreadsheets') {
        const spec = body as { properties?: { title?: string }; sheets?: Array<{ properties?: { title?: string }; data?: Array<{ rowData?: Array<{ values?: Array<{ userEnteredValue?: { stringValue?: string } }> }> }> }> };
        const id = `fakeSheet${(counter += 1)}${randomUUID().slice(0, 8)}`;
        const tabs = new Map<string, Tab>();
        for (const tab of spec.sheets?.length ? spec.sheets : [{ properties: { title: 'Sheet1' } }]) {
          const rows = ((tab as (typeof spec.sheets & object)[number]).data?.[0]?.rowData ?? []).map((row) => (row.values ?? []).map((v) => v.userEnteredValue?.stringValue ?? ''));
          tabs.set(tab.properties?.title ?? 'Sheet1', { rows });
        }
        state.sheets.set(id, { title: spec.properties?.title ?? 'Untitled', owned: true, tabs });
        return send(res, 200, { spreadsheetId: id, spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${id}/edit`, properties: { title: spec.properties?.title }, sheets: [...tabs.keys()].map((title, sheetId) => ({ properties: { sheetId, title } })) });
      }
      const append = /^\/v4\/spreadsheets\/([^/]+)\/values\/(.+):append$/.exec(url.pathname);
      if (req.method === 'POST' && append) {
        const sheet = find(append[1] as string, res);
        if (!sheet) return;
        if (url.searchParams.get('valueInputOption') !== 'RAW') return send(res, 400, { error: { code: 400, message: 'this fake only accepts valueInputOption=RAW' } });
        const parsed = parseRange(decodeURIComponent(append[2] as string));
        const tab = parsed ? sheet.tabs.get(parsed.tab) : undefined;
        if (!parsed || !tab) return send(res, 400, { error: { code: 400, message: 'Unable to parse range: ' + decodeURIComponent(append[2] as string) } });
        const rows = (body as { values: unknown[][] }).values;
        for (const row of rows) tab.rows.push(row.map((cell) => String(cell)));
        return send(res, 200, { updates: { updatedRows: rows.length, updatedRange: `${parsed.tab}!A${tab.rows.length}` } });
      }
      const batch = /^\/v4\/spreadsheets\/([^/]+)\/values:batchGet$/.exec(url.pathname);
      if (req.method === 'GET' && batch) {
        const sheet = find(batch[1] as string, res);
        if (!sheet) return;
        const ranges = url.searchParams.getAll('ranges');
        const out = ranges.map((r) => read(sheet, r));
        if (out.some((r) => r === null)) return send(res, 400, { error: { code: 400, message: 'Unable to parse range' } });
        return send(res, 200, { spreadsheetId: batch[1], valueRanges: out });
      }
      const get = /^\/v4\/spreadsheets\/([^/]+)\/values\/(.+)$/.exec(url.pathname);
      if (req.method === 'GET' && get) {
        const sheet = find(get[1] as string, res);
        if (!sheet) return;
        const answer = read(sheet, decodeURIComponent(get[2] as string));
        return answer ? send(res, 200, { ...answer, majorDimension: 'ROWS' }) : send(res, 400, { error: { code: 400, message: 'Unable to parse range: ' + decodeURIComponent(get[2] as string) } });
      }
      return send(res, 404, { error: 'not here' });
    } catch (error) {
      return send(res, 500, { error: String(error) });
    }
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    state,
    options,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fake = await startFakeSheets({ port: Number(process.env['FAKE_SHEETS_PORT'] ?? 4060) });
  console.log(`fake Google (sign-in and Sheets) at ${fake.base}`);
}
