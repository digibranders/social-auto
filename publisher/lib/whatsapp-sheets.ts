/**
 * Google Sheets for the WhatsApp flows: the sign-in that connects a person's Google account (OAuth with PKCE, offline access) and the few
 * Sheets v4 calls the flow steps use (create a sheet, add a row, find a row).
 *
 * The account is asked for only: openid, the email address, the profile name and drive.file. With drive.file the app can open ONLY
 * the spreadsheets it created itself, never the rest of the person's Drive, so a step that points at any other sheet is refused by Google (403/404),
 * which is reported as ONLY_CREATED_HERE.
 *
 * Rows are written with valueInputOption=RAW so Google never parses a cell, and a cell that starts like a formula (= + - @) is also given
 * a leading apostrophe so it stays text when the sheet is exported or opened elsewhere. Secrets (the access and refresh tokens, the
 * client secret) are never put in an error sentence: every error here is a plain sentence that is safe to show and to log.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { GoogleApp } from './google.js';
import { isColumn, MAX_ANSWER } from './whatsapp-flow-io.js';

export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const SHEETS_SCOPES = ['openid', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile', DRIVE_FILE_SCOPE] as const;
export const ONLY_CREATED_HERE = 'Only sheets created from here can be used. Create one, or copy your data into it.';
/** A lookup reads this many rows of the column, no more. */
export const MAX_LOOKUP_ROWS = 5000;
const CALL_MS = 10_000;

/** Google no longer accepts the saved access: the person has to connect again. */
export class SheetsReauthNeeded extends Error {
  constructor() {
    super('Google no longer accepts the saved access. Connect the Google account again.');
    this.name = 'SheetsReauthNeeded';
  }
}

/** Something went wrong that can be told in a plain sentence (this is the sentence). */
export class SheetsFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SheetsFailure';
  }
}

/** Google's addresses, read when used so a test can point them at a pretend Google (dev/fake-sheets.ts). */
const authorizeUrl = (): string => process.env['GOOGLE_AUTHORIZE_URL'] ?? 'https://accounts.google.com/o/oauth2/v2/auth';
const tokenUrl = (): string => process.env['GOOGLE_TOKEN_URL'] ?? 'https://oauth2.googleapis.com/token';
const userinfoUrl = (): string => process.env['GOOGLE_USERINFO_URL'] ?? 'https://openidconnect.googleapis.com/v1/userinfo';
const sheetsUrl = (): string => (process.env['GOOGLE_SHEETS_URL'] ?? 'https://sheets.googleapis.com').replace(/\/$/, '');

/* ───────────────────────── sign-in ───────────────────────── */

export function newPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function sheetsAuthorizeUrl(options: { clientId: string; redirectUri: string; state: string; challenge: string }): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    state: options.state,
    scope: SHEETS_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    code_challenge: options.challenge,
    code_challenge_method: 'S256',
  });
  return `${authorizeUrl()}?${params}`;
}

const deadline = (signal?: AbortSignal): AbortSignal => signal ?? AbortSignal.timeout(CALL_MS);

async function call(url: string, init: RequestInit & { signal?: AbortSignal | undefined }): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: deadline(init.signal), redirect: 'error' });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new SheetsFailure(timedOut ? 'Google took too long to answer.' : 'Could not reach Google.');
  }
}

const jsonOf = async (response: Response): Promise<Record<string, unknown>> => {
  const body: unknown = await response.json().catch(() => ({}));
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
};

async function tokenRequest(app: GoogleApp, fields: Record<string, string>, signal?: AbortSignal): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await call(tokenUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, ...fields }),
    signal,
  });
  return { status: response.status, body: await jsonOf(response) };
}

export interface SheetsTokens {
  /** Secret: never print or log either token. */
  accessToken: string;
  refreshToken: string;
  scopes: string[];
}

/** Swaps the one-time code for tokens, proving it with the PKCE verifier. */
export async function exchangeSheetsCode(app: GoogleApp, redirectUri: string, code: string, verifier: string, signal?: AbortSignal): Promise<SheetsTokens> {
  const { body } = await tokenRequest(app, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier }, signal);
  if (typeof body['access_token'] !== 'string') throw new SheetsFailure('Google did not accept the sign-in. Try connecting again.');
  if (typeof body['refresh_token'] !== 'string') throw new SheetsFailure('Google did not send a refresh token, so the connection could not last. Remove this app under the Google account’s third-party access, then connect again.');
  return { accessToken: body['access_token'], refreshToken: body['refresh_token'], scopes: typeof body['scope'] === 'string' ? body['scope'].split(/\s+/).filter(Boolean) : [] };
}

/** The email of the account that just signed in. */
export async function accountEmail(accessToken: string, signal?: AbortSignal): Promise<string> {
  const response = await call(userinfoUrl(), { headers: { Authorization: `Bearer ${accessToken}` }, signal });
  const body = await jsonOf(response);
  if (!response.ok || typeof body['email'] !== 'string' || !body['email']) throw new SheetsFailure('Google did not tell which account signed in.');
  return body['email'].slice(0, 200);
}

/** A fresh access token from the saved refresh token. invalid_grant means the access is gone: the person must connect again. */
export async function refreshAccessToken(app: GoogleApp, refreshToken: string, signal?: AbortSignal): Promise<string> {
  const { status, body } = await tokenRequest(app, { grant_type: 'refresh_token', refresh_token: refreshToken }, signal);
  if (body['error'] === 'invalid_grant') throw new SheetsReauthNeeded();
  if (status < 200 || status >= 300 || typeof body['access_token'] !== 'string') throw new SheetsFailure('Google did not give a new access. Try again in a moment.');
  return body['access_token'];
}

/* ───────────────────────── cells ───────────────────────── */

/** What is written into a cell: text only, cut to 500 characters, and a value that starts like a formula gets a leading apostrophe. */
export function cellText(value: string): string {
  const text = value.slice(0, MAX_ANSWER);
  return /^[=+\-@\t\r]/.test(text) ? `'${text}`.slice(0, MAX_ANSWER) : text;
}

/** A cell read back: the apostrophe we put in front of a formula-like value is taken off again. */
export const readCell = (value: string): string => (/^'[=+\-@\t\r]/.test(value) ? value.slice(1) : value).slice(0, MAX_ANSWER);

/* ───────────────────────── the Sheets API ───────────────────────── */

const SHEET_ID = /^[A-Za-z0-9_-]{8,120}$/;
const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });
const quoted = (tab: string): string => `'${tab.replace(/'/g, "''")}'`;

async function checked(response: Response): Promise<Record<string, unknown>> {
  if (response.ok) return jsonOf(response);
  const body = await jsonOf(response);
  const reason = JSON.stringify(body['error'] ?? '').toLowerCase();
  if (response.status === 401) throw new SheetsReauthNeeded();
  if (response.status === 429 || (response.status === 403 && /ratelimit|quota/.test(reason))) throw new SheetsFailure('Google is busy right now. Try again in a minute.');
  if (response.status === 403 || response.status === 404) throw new SheetsFailure(ONLY_CREATED_HERE);
  if (response.status === 400 && /range|parse|sheet/.test(reason)) throw new SheetsFailure('The tab was not found in that sheet. Check its name.');
  throw new SheetsFailure('Google did not accept that request.');
}

const sheetId = (id: string): string => {
  if (!SHEET_ID.test(id)) throw new SheetsFailure('The sheet id is not valid.');
  return id;
};

export interface CreatedSheet {
  id: string;
  url: string;
  /** The name of its first tab. */
  sheet: string;
}

/** Creates a spreadsheet owned by the connected account with a header row, which is what lets the flows use it later. */
export async function createSpreadsheet(accessToken: string, title: string, headers: readonly string[], signal?: AbortSignal): Promise<CreatedSheet> {
  const body = {
    properties: { title: title.slice(0, 100) },
    sheets: [{ properties: { title: 'Sheet1' }, data: [{ startRow: 0, startColumn: 0, rowData: [{ values: headers.map((h) => ({ userEnteredValue: { stringValue: cellText(h) } })) }] }] }],
  };
  const answer = await checked(await call(`${sheetsUrl()}/v4/spreadsheets`, { method: 'POST', headers: { ...bearer(accessToken), 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal }));
  const tabs = Array.isArray(answer['sheets']) ? (answer['sheets'] as Array<{ properties?: { title?: unknown } }>) : [];
  const first = tabs[0]?.properties?.title;
  if (typeof answer['spreadsheetId'] !== 'string' || typeof answer['spreadsheetUrl'] !== 'string') throw new SheetsFailure('Google did not say which sheet it made.');
  return { id: answer['spreadsheetId'], url: answer['spreadsheetUrl'], sheet: typeof first === 'string' ? first : 'Sheet1' };
}

/** Adds one row below the last one of a tab. */
export async function appendRow(accessToken: string, spreadsheetId: string, tab: string, values: readonly string[], signal?: AbortSignal): Promise<void> {
  const id = sheetId(spreadsheetId);
  if (!tab.trim()) throw new SheetsFailure('The tab was not found in that sheet. Check its name.');
  const query = new URLSearchParams({ valueInputOption: 'RAW', insertDataOption: 'INSERT_ROWS' });
  const url = `${sheetsUrl()}/v4/spreadsheets/${id}/values/${encodeURIComponent(`${quoted(tab)}!A1`)}:append?${query}`;
  await checked(await call(url, { method: 'POST', headers: { ...bearer(accessToken), 'Content-Type': 'application/json' }, body: JSON.stringify({ majorDimension: 'ROWS', values: [values.map(cellText)] }), signal }));
}

const norm = (value: string): string => value.trim().toLowerCase();

/**
 * Finds the first row (the header row too) whose cell in `column` equals `value` (not case sensitive, spaces at the ends ignored), and
 * reads the wanted cells of that row. Looks at the first MAX_LOOKUP_ROWS rows.
 */
export async function findRow(
  accessToken: string,
  spreadsheetId: string,
  tab: string,
  column: string,
  value: string,
  returns: ReadonlyArray<{ variable: string; column: string }>,
  signal?: AbortSignal,
): Promise<{ found: boolean; values: Record<string, string> }> {
  const id = sheetId(spreadsheetId);
  if (!isColumn(column) || returns.some((r) => !isColumn(r.column))) throw new SheetsFailure('A column must be a letter such as B.');
  if (!tab.trim()) throw new SheetsFailure('The tab was not found in that sheet. Check its name.');
  const wanted = norm(value);
  if (!wanted) return { found: false, values: {} };
  const letter = column.toUpperCase();
  const base = `${sheetsUrl()}/v4/spreadsheets/${id}/values`;
  const searched = await checked(await call(`${base}/${encodeURIComponent(`${quoted(tab)}!${letter}1:${letter}${MAX_LOOKUP_ROWS}`)}`, { headers: bearer(accessToken), signal }));
  const rows = Array.isArray(searched['values']) ? (searched['values'] as unknown[]) : [];
  const index = rows.findIndex((row) => Array.isArray(row) && typeof row[0] === 'string' && norm(readCell(row[0])) === wanted);
  if (index < 0) return { found: false, values: {} };
  if (returns.length === 0) return { found: true, values: {} };
  const row = index + 1;
  const query = new URLSearchParams();
  for (const r of returns) query.append('ranges', `${quoted(tab)}!${r.column.toUpperCase()}${row}:${r.column.toUpperCase()}${row}`);
  const read = await checked(await call(`${base}:batchGet?${query}`, { headers: bearer(accessToken), signal }));
  const ranges = Array.isArray(read['valueRanges']) ? (read['valueRanges'] as Array<{ values?: unknown[][] }>) : [];
  const values: Record<string, string> = {};
  returns.forEach((r, i) => {
    const cell = ranges[i]?.values?.[0]?.[0];
    values[r.variable] = typeof cell === 'string' ? readCell(cell) : '';
  });
  return { found: true, values };
}
