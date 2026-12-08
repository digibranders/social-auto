/** The words and checks of the Connectors page, kept apart from the page so they can be tested without a browser. */
import type { CrmConnection, CrmData } from '../shared/whatsapp-crm.ts';
import type { ConnectNotice } from './route.ts';

export const NOTICE_TEXT: Record<ConnectNotice, { good: boolean; text: string }> = {
  connected: { good: true, text: 'Google is connected. You can now pick it in a flow.' },
  denied: { good: false, text: 'You chose not to share. Nothing was connected.' },
  scope: { good: false, text: 'Google did not give access to the sheets this app needs. Connect again and keep the Drive file box ticked.' },
  failed: { good: false, text: 'Google did not finish connecting. Try again.' },
  expired: { good: false, text: 'That link ran out of time. Start again.' },
};

export interface ConnectorCard {
  id: 'googleSheets' | 'httpAuth';
  name: string;
  vendor: string;
  mark: string;
  blurb: string;
  connected: number;
  /** False when the server cannot offer it yet. */
  available: boolean;
  unavailable: string;
}

/** The two apps the page offers, with how many accounts of each are connected. */
export function cardsOf(data: Pick<CrmData, 'connections' | 'connectors'>): ConnectorCard[] {
  const count = (kind: CrmConnection['kind']): number => data.connections.filter((c) => c.kind === kind).length;
  return [
    { id: 'googleSheets', name: 'Google Sheets', vendor: 'Google', mark: 'Gs', blurb: 'Add rows to a sheet and find a row, from a flow.', connected: count('googleSheets'), available: data.connectors.googleSheets, unavailable: 'Not set up on this server yet' },
    { id: 'httpAuth', name: 'Web Request', vendor: 'Digibranders', mark: 'Wr', blurb: 'Call any web address from a flow, with an optional saved header.', connected: count('httpAuth'), available: true, unavailable: '' },
  ];
}

export interface AccountRow {
  id: string;
  kind: CrmConnection['kind'];
  label: string;
  kindLabel: string;
  account: string;
  ok: boolean;
  statusLabel: string;
  canReconnect: boolean;
}

export function accountRows(connections: readonly CrmConnection[]): AccountRow[] {
  return connections.map((c) => ({
    id: c.id,
    kind: c.kind,
    label: c.label,
    kindLabel: c.kind === 'googleSheets' ? 'Google Sheets' : 'Saved header',
    account: c.kind === 'googleSheets' ? (c.meta['email'] ?? '') : (c.meta['headerName'] ?? ''),
    ok: c.status === 'ok',
    statusLabel: c.status === 'ok' ? 'Connected' : 'Needs reconnect',
    canReconnect: c.kind === 'googleSheets',
  }));
}

/** Google's address is followed only when it is a secure web address (or this computer, for local tests). */
export function safeRedirect(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return url.toString();
    if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) return url.toString();
  } catch {
    /* not an address */
  }
  return null;
}

/** What to say when a connection cannot be removed because flows use it. */
export const usedByMessage = (flowNames: readonly string[]): string => `Used by: ${flowNames.join(', ')}. Take it out of those flows first.`;

const HEADER_NAME = /^[A-Za-z0-9-]{1,40}$/;

/** A saved header is checked here only to save a trip; the server checks it again. Returns a plain sentence, or null when fine. */
export function headerProblem(input: { label: string; headerName: string; headerValue: string }): string | null {
  if (!input.label.trim()) return 'Give it a name you will recognise.';
  if (input.label.trim().length > 60) return 'The name can be at most 60 characters.';
  if (!HEADER_NAME.test(input.headerName.trim())) return 'The header name can use letters, numbers and dashes, such as Authorization or X-Api-Key.';
  if (!input.headerValue.trim()) return 'Enter the value to send, such as Bearer followed by your key.';
  if (input.headerValue.length > 1000) return 'The value is too long.';
  return null;
}

/** The option words for choosing a connection in a flow step. */
export function connectionOptions(connections: readonly CrmConnection[], kind: CrmConnection['kind']): Array<[string, string]> {
  return connections
    .filter((c) => c.kind === kind)
    .map((c): [string, string] => [c.id, `${c.label}${kind === 'httpAuth' ? ` (${c.meta['headerName'] ?? 'header'})` : c.meta['email'] ? ` (${c.meta['email']})` : ''}${c.status === 'ok' ? '' : ' - needs reconnect'}`]);
}

/** Column letters A to Z only. */
export const cleanColumn = (value: string): string => value.trim().toUpperCase().replace(/[^A-Z]/g, '').slice(0, 1);

/** The header names typed in the Create a new sheet window: separated by commas, empty ones dropped, at most 20. */
export const splitHeaders = (value: string): string[] => value.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20);
