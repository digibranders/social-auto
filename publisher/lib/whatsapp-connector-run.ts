/**
 * Does the outside calls of the flow steps Web Request, Add Row to Sheet and Find Row in Sheet (the engine only says what to do:
 * whatsapp-flows.ts). It never throws and never marks a person as failed: whatever goes wrong becomes the step's "failed" exit with a plain
 * reason that goes to the log. The log never has an address, a query, a header or a body.
 *
 * Limits: 5 web requests and 8 seconds each per run, 300 web requests per client per hour, rows per client per day (WHATSAPP_SHEETS_DAILY_CAP),
 * and 30 seconds in all for one run. A client's step can only use that client's own saved connections.
 */
import { createHash } from 'node:crypto';
import { decrypt, parseKey } from './crypto.js';
import type { GoogleApp } from './google.js';
import { changeConnectors, changeUsage } from './whatsapp-connectors-store.js';
import { loadConnectors } from './store.js';
import { findConnection, markNeedsReconnect, type Connection } from './whatsapp-connectors.js';
import { takeHttp, takeRows } from './whatsapp-connector-usage.js';
import { readPath } from './whatsapp-flow-io.js';
import { defaultDeps, NetBlocked, safeFetch, type NetDeps } from './whatsapp-net.js';
import { appendRow, findRow, refreshAccessToken, SheetsFailure, SheetsReauthNeeded } from './whatsapp-sheets.js';
import type { FlowIo, IoOutcome } from './whatsapp-flows.js';

export const MAX_HTTP_PER_RUN = 5;
export const MAX_RUN_MS = 30_000;
const SHEET_STEP_MS = 12_000;
const TOKEN_MS = 50 * 60_000;

/** What one run has used so far. */
export interface RunCounts {
  http: number;
  startedAt: number;
}
export const newRunCounts = (now: number = Date.now()): RunCounts => ({ http: 0, startedAt: now });

export interface RunIoDeps {
  net?: NetDeps;
  /** The Google app (client id and secret); read from the environment by default. */
  app?: GoogleApp | null;
  clock?: () => number;
}

export type IoResult = IoOutcome & { /** A plain reason, for the log, when the exit is not the good one. */ reason?: string };

const failed = (reason: string): IoResult => ({ port: 'failed', vars: {}, reason });

const googleApp = (): GoogleApp | null => {
  const clientId = process.env['GOOGLE_CLIENT_ID'];
  const clientSecret = process.env['GOOGLE_CLIENT_SECRET'];
  return clientId && clientSecret ? { clientId, clientSecret } : null;
};

function secretOf(connection: Connection): string | null {
  if (!connection.secret) return null;
  try {
    return decrypt(connection.secret, parseKey(process.env['CHANNEL_KEY']));
  } catch {
    return null;
  }
}

/** Access tokens last an hour: kept in memory per connection so a busy flow does not ask Google for a new one every time. */
const tokens = new Map<string, { token: string; until: number }>();
export const clearTokenCache = (): void => tokens.clear();
const tokenKey = (brand: string, connection: Connection): string => `${brand}:${connection.id}:${createHash('sha256').update(connection.secret ?? '').digest('hex').slice(0, 12)}`;

async function accessTokenFor(brand: string, connection: Connection, app: GoogleApp, now: number, fresh: boolean, signal: AbortSignal): Promise<string> {
  const key = tokenKey(brand, connection);
  const kept = tokens.get(key);
  if (!fresh && kept && kept.until > now) return kept.token;
  const refresh = secretOf(connection);
  if (!refresh) throw new SheetsReauthNeeded();
  const token = await refreshAccessToken(app, refresh, signal);
  tokens.set(key, { token, until: now + TOKEN_MS });
  return token;
}

const header = (connection: Connection, value: string): Record<string, string> => ({ [connection.meta['headerName'] ?? 'Authorization']: value });

const textual = (type: string): boolean => /^(application\/([a-z0-9.+-]*\+)?json|text\/)/i.test(type.trim());

async function runHttp(brand: string, io: Extract<FlowIo, { kind: 'http' }>, counts: RunCounts, now: number, deps: RunIoDeps): Promise<IoResult> {
  if (io.url === null) return failed('the web address could not be made (a variable was in the host name)');
  counts.http++;
  if (counts.http > MAX_HTTP_PER_RUN) return failed(`more than ${MAX_HTTP_PER_RUN} web requests in one run`);
  if (!(await changeUsage(brand, (file) => takeHttp(file, now)))) return failed('the limit of web requests for this hour is reached');
  let extra: Record<string, string> = {};
  if (io.connectionId) {
    const { file } = await loadConnectors(brand);
    const saved = findConnection(file, io.connectionId, 'httpAuth');
    const value = saved ? secretOf(saved) : null;
    if (!saved || value === null) return failed('the saved header is not available');
    extra = header(saved, value);
  }
  const hasBody = io.body !== undefined;
  const headers = { Accept: 'application/json, text/plain;q=0.9, */*;q=0.1', 'User-Agent': 'social-auto-flows/1', ...(hasBody ? { 'Content-Type': 'application/json' } : {}), ...extra };
  let answer;
  try {
    answer = await safeFetch({ method: io.method, url: io.url, headers, body: io.body }, deps.net ?? defaultDeps());
  } catch (error) {
    return failed(error instanceof NetBlocked ? error.message : 'the request could not be made');
  }
  if (answer.status >= 300 && answer.status < 400) return failed('the address sent us somewhere else (redirects are not followed)');
  if (answer.status < 200 || answer.status >= 300) return failed(`the other side answered with status ${answer.status}`);
  if (io.saveAs.length === 0) return { port: 'success', vars: {} };
  if (!textual(answer.contentType)) return failed('the answer was not JSON or text');
  if (answer.truncated) return failed('the answer was too long to read');
  let parsed: unknown;
  try {
    parsed = JSON.parse(answer.text);
  } catch {
    return failed('the answer was not valid JSON');
  }
  const vars: Record<string, string> = {};
  for (const save of io.saveAs) vars[save.variable] = readPath(parsed, save.path);
  return { port: 'success', vars };
}

async function runSheets(brand: string, io: Extract<FlowIo, { kind: 'sheetsAppend' | 'sheetsLookup' }>, now: number, deps: RunIoDeps): Promise<IoResult> {
  const app = deps.app === undefined ? googleApp() : deps.app;
  if (!app) return failed('Google is not set up on this server');
  const { file } = await loadConnectors(brand);
  const connection = findConnection(file, io.connectionId, 'googleSheets');
  if (!connection) return failed('the Google connection is not available');
  if (connection.status === 'needsReconnect') return failed('the Google connection needs to be connected again');
  if (io.kind === 'sheetsAppend' && !(await changeUsage(brand, (usage) => takeRows(usage, 1, now)))) return failed("the limit of sheet rows for today is reached");
  const signal = AbortSignal.timeout(SHEET_STEP_MS);
  const work = async (fresh: boolean): Promise<IoResult> => {
    const token = await accessTokenFor(brand, connection, app, now, fresh, signal);
    if (io.kind === 'sheetsAppend') {
      await appendRow(token, io.spreadsheetId, io.sheet, io.values, signal);
      return { port: 'success', vars: {} };
    }
    const found = await findRow(token, io.spreadsheetId, io.sheet, io.column, io.value, io.returns, signal);
    return found.found ? { port: 'found', vars: found.values } : { port: 'notFound', vars: {} };
  };
  try {
    try {
      return await work(false);
    } catch (error) {
      // A kept access token may have run out: one more try with a fresh one before the access is taken as gone.
      if (!(error instanceof SheetsReauthNeeded)) throw error;
      return await work(true);
    }
  } catch (error) {
    if (error instanceof SheetsReauthNeeded) {
      tokens.delete(tokenKey(brand, connection));
      await changeConnectors(brand, (current) => ({ file: markNeedsReconnect(current, connection.id), extra: null })).catch(() => undefined);
      return failed('Google no longer accepts the saved access, so the connection must be connected again');
    }
    return failed(error instanceof SheetsFailure ? error.message : 'Google could not be reached');
  }
}

/** Does one outside step. Never throws. */
export async function runIo(brand: string, io: FlowIo, counts: RunCounts, now: number, deps: RunIoDeps = {}): Promise<IoResult> {
  try {
    const clock = deps.clock ?? Date.now;
    if (clock() - counts.startedAt > MAX_RUN_MS) return failed('this run used up its time');
    // A plain send is the flow runner's own to carry out.
    if (io.kind === 'send') return failed('not an outside step');
    return io.kind === 'http' ? await runHttp(brand, io, counts, now, deps) : await runSheets(brand, io, now, deps);
  } catch {
    return failed('something unexpected happened');
  }
}

/** An access token for a connected Google account (kept for a while), for the dashboard's own calls such as creating a sheet. */
export async function googleTokenFor(brand: string, connection: Connection, now: number, signal: AbortSignal, app: GoogleApp | null = googleApp()): Promise<string> {
  if (!app) throw new SheetsFailure('Google is not set up on this server yet.');
  return accessTokenFor(brand, connection, app, now, false, signal);
}

/** Forgets a kept access token (after the connection was removed or reconnected). */
export const forgetToken = (brand: string, connection: Connection): void => void tokens.delete(tokenKey(brand, connection));
