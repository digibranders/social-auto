import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { startFakeSheets, type FakeGoogle } from '../dev/fake-sheets.ts';

let fake: FakeGoogle;
const APP = { clientId: 'client-id', clientSecret: 'client-secret' };
const REDIRECT = 'https://social.example.com/publisher/api/whatsapp-google-callback';
const sheets = await import('./whatsapp-sheets.ts');

before(async () => {
  fake = await startFakeSheets();
  process.env['GOOGLE_AUTHORIZE_URL'] = `${fake.base}/o/oauth2/v2/auth`;
  process.env['GOOGLE_TOKEN_URL'] = `${fake.base}/token`;
  process.env['GOOGLE_USERINFO_URL'] = `${fake.base}/userinfo`;
  process.env['GOOGLE_SHEETS_URL'] = fake.base;
});
after(async () => {
  await fake.close();
});

/** Walks the pretend consent screen and returns the code Google would send back. */
async function consent(url: string): Promise<{ code: string; state: string }> {
  const answer = await fetch(url, { redirect: 'manual' });
  assert.equal(answer.status, 302, await answer.clone().text());
  const back = new URL(answer.headers.get('location') ?? '');
  return { code: back.searchParams.get('code') ?? '', state: back.searchParams.get('state') ?? '' };
}

async function signIn(): Promise<{ access: string; refresh: string; scopes: string[] }> {
  const pkce = sheets.newPkce();
  const { code } = await consent(sheets.sheetsAuthorizeUrl({ clientId: APP.clientId, redirectUri: REDIRECT, state: 's1', challenge: pkce.challenge }));
  const tokens = await sheets.exchangeSheetsCode(APP, REDIRECT, code, pkce.verifier);
  return { access: tokens.accessToken, refresh: tokens.refreshToken, scopes: tokens.scopes };
}

test('the PKCE pair is a long random verifier and the S256 challenge of it', () => {
  const a = sheets.newPkce();
  const b = sheets.newPkce();
  assert.notEqual(a.verifier, b.verifier);
  assert.match(a.verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.equal(a.challenge, createHash('sha256').update(a.verifier).digest('base64url'));
});

test('the sign-in address asks for the four scopes and nothing else, offline, with a consent screen and PKCE', () => {
  const url = new URL(sheets.sheetsAuthorizeUrl({ clientId: 'cid', redirectUri: REDIRECT, state: 'st', challenge: 'ch' }));
  const q = url.searchParams;
  assert.deepEqual(q.get('scope')?.split(' ').sort(), ['https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile', 'openid']);
  assert.equal(q.get('access_type'), 'offline');
  assert.equal(q.get('prompt'), 'consent');
  assert.equal(q.get('code_challenge'), 'ch');
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.equal(q.get('state'), 'st');
  assert.equal(q.get('redirect_uri'), REDIRECT);
  assert.equal(q.get('response_type'), 'code');
  assert.equal(q.has('client_secret'), false);
});

test('the code is exchanged with the verifier, the granted scopes are listed, and the account email is read', async () => {
  const done = await signIn();
  assert.equal(done.refresh, 'fake-refresh-token');
  assert.ok(done.scopes.includes('https://www.googleapis.com/auth/drive.file'));
  assert.equal(await sheets.accountEmail(done.access), 'owner@example.com');
  const sent = fake.state.tokenRequests.at(-1);
  assert.equal(sent?.['grant_type'], 'authorization_code');
  assert.equal(sent?.['client_secret'], 'present');
});

test('a wrong verifier is refused by Google, and so is a missing refresh token, in plain words', async () => {
  const pkce = sheets.newPkce();
  const { code } = await consent(sheets.sheetsAuthorizeUrl({ clientId: APP.clientId, redirectUri: REDIRECT, state: 's', challenge: pkce.challenge }));
  await assert.rejects(sheets.exchangeSheetsCode(APP, REDIRECT, code, sheets.newPkce().verifier), sheets.SheetsFailure);
  const quiet = await startFakeSheets({ noRefreshToken: true });
  const was = process.env['GOOGLE_TOKEN_URL'];
  const wasAuth = process.env['GOOGLE_AUTHORIZE_URL'];
  process.env['GOOGLE_TOKEN_URL'] = `${quiet.base}/token`;
  process.env['GOOGLE_AUTHORIZE_URL'] = `${quiet.base}/o/oauth2/v2/auth`;
  try {
    const second = sheets.newPkce();
    const { code: again } = await consent(sheets.sheetsAuthorizeUrl({ clientId: APP.clientId, redirectUri: REDIRECT, state: 's', challenge: second.challenge }));
    await assert.rejects(sheets.exchangeSheetsCode(APP, REDIRECT, again, second.verifier), (e: unknown) => e instanceof sheets.SheetsFailure && /refresh/i.test(e.message));
  } finally {
    process.env['GOOGLE_TOKEN_URL'] = was;
    process.env['GOOGLE_AUTHORIZE_URL'] = wasAuth;
    await quiet.close();
  }
});

test('a refresh gives a new access token; once Google withdrew the access the connection must be made again', async () => {
  const { refresh } = await signIn();
  assert.match(await sheets.refreshAccessToken(APP, refresh), /^fake-access-/);
  const withdrawn = await startFakeSheets();
  const was = process.env['GOOGLE_TOKEN_URL'];
  process.env['GOOGLE_TOKEN_URL'] = `${withdrawn.base}/token`;
  try {
    await fetch(`${withdrawn.base}/__revoke`, { method: 'POST' });
    await assert.rejects(sheets.refreshAccessToken(APP, 'fake-refresh-token'), sheets.SheetsReauthNeeded);
  } finally {
    process.env['GOOGLE_TOKEN_URL'] = was;
    await withdrawn.close();
  }
  await assert.rejects(sheets.refreshAccessToken(APP, 'some-other-token'), sheets.SheetsReauthNeeded, 'an unknown refresh token is the same: invalid_grant');
});

test('a cell that could be run as a formula is written as text', () => {
  for (const [input, out] of [['=SUM(A1)', "'=SUM(A1)"], ['+91 98', "'+91 98"], ['-5', "'-5"], ['@cmd', "'@cmd"], ['\t=x', "'\t=x"], ['\r=x', "'\r=x"], ['Asha', 'Asha'], ['a=b', 'a=b'], ['', ''], ["'quoted", "'quoted"]] as const) assert.equal(sheets.cellText(input), out, JSON.stringify(input));
  assert.equal(sheets.cellText('x'.repeat(900)).length, 500);
  assert.equal(sheets.readCell("'=SUM(A1)"), '=SUM(A1)', 'reading a cell we wrote gives the words back');
  assert.equal(sheets.readCell("'quoted"), "'quoted");
});

test('a new sheet has its header row as text, and the id, address and tab come back', async () => {
  const { access } = await signIn();
  const made = await sheets.createSpreadsheet(access, 'Leads', ['Name', 'Phone', '=EVIL()']);
  assert.match(made.id, /^fakeSheet/);
  assert.match(made.url, /^https:\/\/docs\.google\.com\/spreadsheets\/d\//);
  assert.equal(made.sheet, 'Sheet1');
  const state = (await (await fetch(`${fake.base}/__state`)).json()) as { sheets: Array<{ id: string; tabs: Record<string, string[][]> }> };
  assert.deepEqual(state.sheets.find((s) => s.id === made.id)?.tabs['Sheet1'], [['Name', 'Phone', "'=EVIL()"]]);
});

test('a row is added as raw text, never as a formula, in the order given', async () => {
  const { access } = await signIn();
  const made = await sheets.createSpreadsheet(access, 'Rows', ['Name', 'Note']);
  await sheets.appendRow(access, made.id, 'Sheet1', ['Asha', '=HYPERLINK("http://evil","x")']);
  await sheets.appendRow(access, made.id, 'Sheet1', ['+919800000001', '@SUM(1)']);
  const call = fake.state.sheetCalls.filter((c) => c.path.endsWith(':append')).at(-1);
  assert.equal(call?.query['valueInputOption'], 'RAW', 'RAW, so Google never parses a cell as a formula');
  assert.equal(call?.query['insertDataOption'], 'INSERT_ROWS');
  const state = (await (await fetch(`${fake.base}/__state`)).json()) as { sheets: Array<{ id: string; tabs: Record<string, string[][]> }> };
  assert.deepEqual(state.sheets.find((s) => s.id === made.id)?.tabs['Sheet1'], [['Name', 'Note'], ['Asha', `'=HYPERLINK("http://evil","x")`], ["'+919800000001", "'@SUM(1)"]]);
});

test('a row is found by a value in a column, and the wanted cells of that row come back', async () => {
  const { access } = await signIn();
  const made = await sheets.createSpreadsheet(access, 'Find', ['Name', 'Phone', 'City']);
  await sheets.appendRow(access, made.id, 'Sheet1', ['Asha', '919800000001', 'Pune']);
  await sheets.appendRow(access, made.id, 'Sheet1', ['Ravi', '919800000002', '=Mumbai']);
  const hit = await sheets.findRow(access, made.id, 'Sheet1', 'B', ' 919800000002 ', [{ variable: 'city', column: 'C' }, { variable: 'name', column: 'A' }, { variable: 'far', column: 'F' }]);
  assert.deepEqual(hit, { found: true, values: { city: '=Mumbai', name: 'Ravi', far: '' } });
  assert.deepEqual(await sheets.findRow(access, made.id, 'Sheet1', 'B', '000', [{ variable: 'city', column: 'C' }]), { found: false, values: {} });
  assert.equal((await sheets.findRow(access, made.id, 'Sheet1', 'A', 'asha', [{ variable: 'c', column: 'C' }])).found, true, 'not case sensitive');
  assert.equal((await sheets.findRow(access, made.id, 'Sheet1', 'A', '', [])).found, false, 'an empty value finds nothing');
  assert.equal((await sheets.findRow(access, made.id, 'Sheet1', 'A', 'Name', [])).found, true, 'the header row is a row too');
});

test('a tab name with a quote in it still works', async () => {
  const { access } = await signIn();
  const made = await sheets.createSpreadsheet(access, "Odd tab", ['A']);
  // the fake only has Sheet1: a tab that is not there is a plain failure, not a crash
  await assert.rejects(sheets.appendRow(access, made.id, "Bob's tab", ['x']), (e: unknown) => e instanceof sheets.SheetsFailure && /tab/.test(e.message));
});

test('a sheet that this app did not create is refused with the plain sentence, and an unknown one too', async () => {
  const { access } = await signIn();
  await fetch(`${fake.base}/__seed`, { method: 'POST', body: JSON.stringify({ id: 'someoneElsesSheet1' }) });
  const refused = (e: unknown): boolean => e instanceof sheets.SheetsFailure && e.message === sheets.ONLY_CREATED_HERE;
  await assert.rejects(sheets.appendRow(access, 'someoneElsesSheet1', 'Sheet1', ['x']), refused);
  await assert.rejects(sheets.findRow(access, 'someoneElsesSheet1', 'Sheet1', 'A', 'x', []), refused);
  await assert.rejects(sheets.appendRow(access, 'doesNotExist12345', 'Sheet1', ['x']), refused);
});

test('an access token Google does not accept is the same as access that was withdrawn', async () => {
  await assert.rejects(sheets.appendRow('not-a-token', 'anything12345', 'Sheet1', ['x']), sheets.SheetsReauthNeeded);
});

test('what the person typed cannot change the address of the request', async () => {
  const { access } = await signIn();
  const made = await sheets.createSpreadsheet(access, 'Safe', ['A']);
  await assert.rejects(sheets.appendRow(access, `${made.id}/../../x`, 'Sheet1', ['x']), sheets.SheetsFailure);
  await assert.rejects(sheets.findRow(access, made.id, 'Sheet1', 'A1:Z9', 'x', []), sheets.SheetsFailure);
  await assert.rejects(sheets.findRow(access, made.id, 'Sheet1', 'A', 'x', [{ variable: 'v', column: '9' }]), sheets.SheetsFailure);
});

test('the whole step is cut short by the deadline it was given', async () => {
  const { access } = await signIn();
  const gone = AbortSignal.abort();
  await assert.rejects(sheets.createSpreadsheet(access, 'x', ['a'], gone), (e: unknown) => e instanceof sheets.SheetsFailure && /too long|time/.test(e.message));
});
