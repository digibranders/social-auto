/**
 * The saved connections of one client's WhatsApp flows, as actions of POST /api/whatsapp-crm (this file is called from there) and the
 * part of the GET answer that lists them:
 *
 *   addHttpAuth {label, headerName, headerValue}     save a secret header for Web Request steps (encrypted; never shown again)
 *   renameConnection {id, label}
 *   removeConnection {id}                            refused, with the names of the flows, while a flow uses it
 *   googleSheetsConnectUrl {connectionId?, returnUrl?}  the Google consent address (PKCE, signed state); connectionId reconnects that one; returnUrl (an https address
 *                                                    the caller has already checked) is where the person goes afterwards instead of the dashboard
 *   createSheet {connectionId, title, headers[]}     a new spreadsheet with a header row, owned by the connected account
 *
 * The Google sign-in is finished by api/_connect/whatsapp-google.ts. A listing carries only id, kind, label, status, meta and the date;
 * a secret never leaves the server.
 */
import { randomBytes } from 'node:crypto';
import { decrypt, encrypt, parseKey } from '../lib/crypto.js';
import { describeError } from '../lib/http.js';
import { loadConnectors, loadWhatsAppCrm } from '../lib/store.js';
import { signState } from '../lib/whatsapp-connect-state.js';
import {
  addConnection,
  addPending,
  cleanHeaderName,
  cleanHeaderValue,
  findConnection,
  flowsUsing,
  markNeedsReconnect,
  publicConnection,
  removeConnection,
  renameConnection,
  type PublicConnection,
} from '../lib/whatsapp-connectors.js';
import { changeConnectors } from '../lib/whatsapp-connectors-store.js';
import { forgetToken, googleTokenFor } from '../lib/whatsapp-connector-run.js';
import { CrmError } from '../lib/whatsapp-crm.js';
import { createSpreadsheet, newPkce, SheetsFailure, SheetsReauthNeeded, sheetsAuthorizeUrl } from '../lib/whatsapp-sheets.js';

export const CONNECTOR_ACTIONS = ['addHttpAuth', 'renameConnection', 'removeConnection', 'googleSheetsConnectUrl', 'createSheet'] as const;
export type ConnectorAction = (typeof CONNECTOR_ACTIONS)[number];
export const isConnectorAction = (value: string): value is ConnectorAction => (CONNECTOR_ACTIONS as readonly string[]).includes(value);

/** A connection cannot be removed while flows use it: `problems` are the flows' names. */
export class ConnectionInUseError extends CrmError {
  readonly problems: string[];
  constructor(names: string[]) {
    super(`This connection is used by ${names.join(', ')}. Take it out of those flows first.`, 409);
    this.name = 'ConnectionInUseError';
    this.problems = names;
  }
}

const SERVER_KEY_MISSING = 'The server cannot keep a secret safely yet (its encryption key is not set).';

function serverKey(): Buffer {
  try {
    return parseKey(process.env['CHANNEL_KEY']);
  } catch {
    throw new CrmError(SERVER_KEY_MISSING, 503);
  }
}

const googleKeys = (): { clientId: string; clientSecret: string } | null => {
  const clientId = process.env['GOOGLE_CLIENT_ID'];
  const clientSecret = process.env['GOOGLE_CLIENT_SECRET'];
  return clientId && clientSecret ? { clientId, clientSecret } : null;
};

/** Where Google sends the person back to: this server's own public address, which must also be listed in the Google Cloud console. */
export const googleRedirectUri = (fallbackOrigin: string): string => `${(process.env['PUBLIC_ORIGIN'] ?? fallbackOrigin).replace(/\/$/, '')}/api/whatsapp-google-callback`;

/** What GET adds to the client's answer: the connections (no secrets) and whether Google sheets can be connected on this server at all. */
export async function connectorsView(brand: string): Promise<{ connections: PublicConnection[]; connectors: { googleSheets: boolean } }> {
  const { file } = await loadConnectors(brand);
  let keyed = true;
  try {
    parseKey(process.env['CHANNEL_KEY']);
  } catch {
    keyed = false;
  }
  return { connections: file.connections.map(publicConnection), connectors: { googleSheets: keyed && googleKeys() !== null } };
}

/** The connections as the publish check wants them (no secrets). */
export async function connectionsForChecks(brand: string): Promise<Array<{ id: string; kind: 'googleSheets' | 'httpAuth'; status: 'ok' | 'needsReconnect'; label: string }>> {
  const { file } = await loadConnectors(brand);
  return file.connections.map((c) => ({ id: c.id, kind: c.kind, status: c.status, label: c.label }));
}

const text = (value: unknown, what: string, max: number): string => {
  const out = typeof value === 'string' ? value.trim() : '';
  if (!out) throw new CrmError(`${what} is needed.`);
  if (out.length > max) throw new CrmError(`${what} can be at most ${max} characters.`);
  return out;
};

async function createSheet(brand: string, body: Record<string, unknown>, now: number): Promise<Record<string, unknown>> {
  const title = text(body['title'], 'The sheet name', 100);
  const raw = body['headers'];
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 20 || raw.some((h) => typeof h !== 'string')) throw new CrmError('Give one to twenty column names.');
  const headers = (raw as string[]).map((h) => h.trim().slice(0, 100));
  if (headers.some((h) => !h)) throw new CrmError('A column name cannot be empty.');
  const { file } = await loadConnectors(brand);
  const connection = findConnection(file, body['connectionId'], 'googleSheets');
  if (!connection) throw new CrmError('Choose a connected Google account first.', 404);
  if (connection.status === 'needsReconnect') throw new CrmError('This Google account needs to be connected again. Open Connectors and reconnect it.', 409);
  const signal = AbortSignal.timeout(20_000);
  try {
    const token = await googleTokenFor(brand, connection, now, signal);
    const made = await createSpreadsheet(token, title, headers, signal);
    return { id: made.id, url: made.url, sheet: made.sheet };
  } catch (error) {
    if (error instanceof SheetsReauthNeeded) {
      forgetToken(brand, connection);
      await changeConnectors(brand, (current) => ({ file: markNeedsReconnect(current, connection.id), extra: null })).catch(() => undefined);
      throw new CrmError('Google no longer accepts the saved access. Reconnect the account under Connectors.', 409);
    }
    if (error instanceof SheetsFailure) throw new CrmError(error.message, 502);
    console.error(`whatsapp connectors: ${brand}: create sheet failed: ${describeError(error)}`);
    throw new CrmError('The sheet could not be created.', 502);
  }
}

/** Does one connector action. Throws CrmError with a plain sentence when it is refused. */
export async function connectorAction(brand: string, action: ConnectorAction, body: Record<string, unknown>, now: number, origin: string): Promise<Record<string, unknown>> {
  switch (action) {
    case 'addHttpAuth': {
      const headerName = cleanHeaderName(body['headerName']);
      const headerValue = cleanHeaderValue(body['headerValue']);
      const key = serverKey();
      return changeConnectors(brand, (file) => {
        const made = addConnection(file, { kind: 'httpAuth', label: body['label'], secret: encrypt(headerValue, key), meta: { headerName } }, now);
        return { file: made.file, extra: { id: made.connection.id } };
      });
    }
    case 'renameConnection':
      return changeConnectors(brand, (file) => ({ file: renameConnection(file, body['id'], body['label']), extra: {} }));
    case 'removeConnection': {
      const id = typeof body['id'] === 'string' ? body['id'] : '';
      const { file: crm } = await loadWhatsAppCrm(brand);
      const used = flowsUsing(crm.flowGraphs ?? [], id);
      if (used.length > 0) throw new ConnectionInUseError(used);
      const { file } = await loadConnectors(brand);
      const gone = findConnection(file, id);
      const result = await changeConnectors(brand, (current) => ({ file: removeConnection(current, id), extra: {} }));
      if (gone) forgetToken(brand, gone);
      return result;
    }
    case 'googleSheetsConnectUrl': {
      const app = googleKeys();
      if (!app) throw new CrmError('Connecting Google is not set up on this server yet.', 503);
      const key = serverKey();
      let connectionId: string | undefined;
      if (body['connectionId'] !== undefined && body['connectionId'] !== null) {
        const { file } = await loadConnectors(brand);
        const existing = findConnection(file, body['connectionId'], 'googleSheets');
        if (!existing) throw new CrmError('That connection does not exist.', 404);
        connectionId = existing.id;
      }
      const returnUrl = body['returnUrl'];
      if (returnUrl !== undefined && (typeof returnUrl !== 'string' || returnUrl.length > 500 || !/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/)[^\s]+$/.test(returnUrl))) throw new CrmError('The return address must be an https address (or one on this machine, while a product is being built).');
      const pkce = newPkce();
      const nonce = randomBytes(16).toString('hex');
      await changeConnectors(brand, (file) => ({ file: addPending(file, { nonce, verifier: encrypt(pkce.verifier, key), connectionId, returnUrl: typeof returnUrl === 'string' ? returnUrl : undefined }, now), extra: null }));
      return { url: sheetsAuthorizeUrl({ clientId: app.clientId, redirectUri: googleRedirectUri(origin), state: signState({ brand, nonce }, key, now), challenge: pkce.challenge }) };
    }
    case 'createSheet':
      return createSheet(brand, body, now);
  }
}

/** The PKCE verifier kept for a pending sign-in, decrypted. */
export const openVerifier = (stored: string): string => decrypt(stored, serverKey());
