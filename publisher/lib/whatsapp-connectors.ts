/**
 * The saved connections of one client's WhatsApp flows (a Google account for Sheets, a saved secret header for web requests), kept in
 * their own file per client (whatsapp-connectors-<client>.json), apart from the customer book so that connecting an account never
 * competes with a contact import.
 *
 * Everything here is pure. A secret is stored encrypted (lib/crypto.ts, CHANNEL_KEY) as the caller hands it over and is never part of what
 * a listing shows: publicConnection is the only way a connection leaves this module for a page or an API answer.
 */
import { randomUUID } from 'node:crypto';
import { CrmError } from './whatsapp-crm.js';
import type { FlowGraph } from './whatsapp-flow-model.js';

export const MAX_CONNECTIONS = 20;
export const MAX_LABEL = 60;
export const MAX_PENDING = 10;
/** How long a started Google sign-in may take before it is thrown away. */
export const PENDING_MS = 10 * 60_000;
const MAX_SECRET = 4096;
const MAX_META_VALUE = 200;

export const CONNECTION_KINDS = ['googleSheets', 'httpAuth'] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];
export type ConnectionStatus = 'ok' | 'needsReconnect';

export interface Connection {
  id: string;
  kind: ConnectionKind;
  label: string;
  createdAt: string;
  status: ConnectionStatus;
  /** Encrypted. Never leaves the server. */
  secret?: string;
  /** What is safe to show: the Google account's email, the name of a saved header. */
  meta: Record<string, string>;
}

/** A Google sign-in that was started and not finished yet: its one-time number and the (encrypted) PKCE verifier. */
export interface PendingConnect {
  nonce: string;
  verifier: string;
  expiresAt: string;
  /** Set when an existing connection is being reconnected. */
  connectionId?: string;
  /** Where a product's customer goes afterwards, when the sign-in was started from a product's page (already checked against the product's registered addresses). */
  returnUrl?: string;
}

export interface ConnectorsFile {
  connections: Connection[];
  pending: PendingConnect[];
}

export const EMPTY_CONNECTORS: ConnectorsFile = { connections: [], pending: [] };

export interface PublicConnection {
  id: string;
  kind: ConnectionKind;
  label: string;
  status: ConnectionStatus;
  meta: Record<string, string>;
  createdAt: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));
const isKind = (value: unknown): value is ConnectionKind => (CONNECTION_KINDS as readonly unknown[]).includes(value);

/** The only view of a connection that may be shown: no secret. */
export const publicConnection = (c: Connection): PublicConnection => ({ id: c.id, kind: c.kind, label: c.label, status: c.status, meta: { ...c.meta }, createdAt: c.createdAt });

const cleanMeta = (raw: unknown): Record<string, string> => {
  const meta: Record<string, string> = {};
  if (isRecord(raw)) for (const [key, value] of Object.entries(raw).slice(0, 5)) if (typeof value === 'string') meta[key.slice(0, 30)] = value.slice(0, MAX_META_VALUE);
  return meta;
};

export function parseConnectorsFile(raw: unknown): ConnectorsFile {
  if (!isRecord(raw)) throw new Error('whatsapp-connectors.json must be an object');
  const list = raw['connections'] === undefined ? [] : raw['connections'];
  const waiting = raw['pending'] === undefined ? [] : raw['pending'];
  if (!Array.isArray(list) || !Array.isArray(waiting)) throw new Error('whatsapp-connectors.json: "connections" and "pending" must be arrays');
  const seen = new Set<string>();
  const connections: Connection[] = [];
  for (const entry of list) {
    if (!isRecord(entry) || typeof entry['id'] !== 'string' || !entry['id'] || seen.has(entry['id']) || !isKind(entry['kind'])) continue;
    if (typeof entry['label'] !== 'string' || !isTime(entry['createdAt'])) continue;
    seen.add(entry['id']);
    connections.push({
      id: entry['id'],
      kind: entry['kind'],
      label: entry['label'].slice(0, MAX_LABEL),
      createdAt: entry['createdAt'],
      status: entry['status'] === 'needsReconnect' ? 'needsReconnect' : 'ok',
      ...(typeof entry['secret'] === 'string' && entry['secret'].length <= MAX_SECRET ? { secret: entry['secret'] } : {}),
      meta: cleanMeta(entry['meta']),
    });
  }
  const pending: PendingConnect[] = [];
  for (const entry of waiting) {
    if (!isRecord(entry) || typeof entry['nonce'] !== 'string' || typeof entry['verifier'] !== 'string' || !isTime(entry['expiresAt'])) continue;
    pending.push({ nonce: entry['nonce'], verifier: entry['verifier'], expiresAt: entry['expiresAt'], ...(typeof entry['connectionId'] === 'string' ? { connectionId: entry['connectionId'] } : {}), ...(typeof entry['returnUrl'] === 'string' ? { returnUrl: entry['returnUrl'] } : {}) });
  }
  return { connections: connections.slice(0, MAX_CONNECTIONS), pending: pending.slice(-MAX_PENDING) };
}

/* ───────────────────────── checks on what a person types ───────────────────────── */

export function cleanLabel(value: unknown): string {
  const label = typeof value === 'string' ? value.trim().slice(0, MAX_LABEL) : '';
  if (!label) throw new CrmError('Give the connection a name.');
  return label;
}

/** Names the request must not set itself: they belong to the connection and the length of the message. */
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer', 'expect', 'proxy-authorization', 'proxy-connection', 'keep-alive']);

export function cleanHeaderName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,39}$/.test(name)) throw new CrmError('The header name can have letters, numbers and dashes only, such as Authorization or X-Api-Key.');
  if (FORBIDDEN_HEADERS.has(name.toLowerCase())) throw new CrmError(`The header "${name}" cannot be used.`);
  return name;
}

export function cleanHeaderValue(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new CrmError('Enter the value to send, such as the key or the token.');
  if (text.length > 500) throw new CrmError('The value can be at most 500 characters.');
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new CrmError('The value cannot have line breaks or control characters.');
  return text;
}

/* ───────────────────────── changes ───────────────────────── */

export function addConnection(file: ConnectorsFile, input: { kind: ConnectionKind; label: unknown; secret: string; meta: Record<string, string> }, now: number): { file: ConnectorsFile; connection: Connection } {
  if (file.connections.length >= MAX_CONNECTIONS) throw new CrmError(`At most ${MAX_CONNECTIONS} connections. Remove one you do not use first.`, 409);
  const connection: Connection = { id: randomUUID(), kind: input.kind, label: cleanLabel(input.label), createdAt: new Date(now).toISOString(), status: 'ok', secret: input.secret, meta: cleanMeta(input.meta) };
  return { file: { ...file, connections: [...file.connections, connection] }, connection };
}

export const findConnection = (file: ConnectorsFile, id: unknown, kind?: ConnectionKind): Connection | undefined =>
  typeof id === 'string' ? file.connections.find((c) => c.id === id && (kind === undefined || c.kind === kind)) : undefined;

function required(file: ConnectorsFile, id: unknown): Connection {
  const found = findConnection(file, id);
  if (!found) throw new CrmError('That connection does not exist.', 404);
  return found;
}

const replaceOne = (file: ConnectorsFile, next: Connection): ConnectorsFile => ({ ...file, connections: file.connections.map((c) => (c.id === next.id ? next : c)) });

export const renameConnection = (file: ConnectorsFile, id: unknown, label: unknown): ConnectorsFile => replaceOne(file, { ...required(file, id), label: cleanLabel(label) });

export const removeConnection = (file: ConnectorsFile, id: unknown): ConnectorsFile => {
  const found = required(file, id);
  return { ...file, connections: file.connections.filter((c) => c.id !== found.id) };
};

/** Google said the saved access is no longer good: the flows that use it stop at their failed exit until the person connects again. */
export function markNeedsReconnect(file: ConnectorsFile, id: string): ConnectorsFile {
  const found = findConnection(file, id);
  return found && found.status !== 'needsReconnect' ? replaceOne(file, { ...found, status: 'needsReconnect' }) : file;
}

/** A fresh secret (after connecting again): the connection works again. */
export const replaceSecret = (file: ConnectorsFile, id: string, secret: string, meta: Record<string, string>): ConnectorsFile => replaceOne(file, { ...required(file, id), secret, status: 'ok', meta: cleanMeta(meta) });

/* ───────────────────────── sign-ins in progress ───────────────────────── */

const alive = (pending: readonly PendingConnect[], now: number): PendingConnect[] => pending.filter((p) => Date.parse(p.expiresAt) > now);

export function addPending(file: ConnectorsFile, input: { nonce: string; verifier: string; connectionId?: string | undefined; returnUrl?: string | undefined }, now: number): ConnectorsFile {
  const entry: PendingConnect = { nonce: input.nonce, verifier: input.verifier, expiresAt: new Date(now + PENDING_MS).toISOString(), ...(input.connectionId ? { connectionId: input.connectionId } : {}), ...(input.returnUrl ? { returnUrl: input.returnUrl } : {}) };
  return { ...file, pending: [...alive(file.pending, now), entry].slice(-MAX_PENDING) };
}

/** Takes a sign-in out by its number: it can be used once, and not after it ran out. */
export function takePending(file: ConnectorsFile, nonce: string, now: number): { file: ConnectorsFile; found: PendingConnect | undefined } {
  const live = alive(file.pending, now);
  const found = live.find((p) => p.nonce === nonce);
  return { file: { ...file, pending: live.filter((p) => p.nonce !== nonce) }, found };
}

/* ───────────────────────── who uses a connection ───────────────────────── */

/** The names of the flows (any status) that have a step using this connection. */
export const flowsUsing = (flows: readonly FlowGraph[], id: string): string[] => flows.filter((f) => f.nodes.some((n) => n.config['connectionId'] === id)).map((f) => f.name);
