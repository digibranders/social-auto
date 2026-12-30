/** One customer's online store: how it is connected, which order steps send a message, and what happened lately. Pure; lib/whatsapp-store-run.ts reads and saves it. */
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { isStoreCountry } from './phone-country.js';
import { CrmError, type CrmFile } from './whatsapp-crm.js';
import { isRecord, isTime } from './whatsapp-crm-base.js';
import { cleanUtilityChoice } from './whatsapp-order-template.js';
import { ORDER_EVENTS, STORE_KINDS, unknownFields, type OrderEvent, type StoreKind } from './whatsapp-store-orders.js';

export interface StoreConnection {
  /** The hard-to-guess part of the address the store calls. */
  id: string;
  kind: StoreKind;
  name: string;
  /** The country its shoppers' numbers belong to when they are typed without a code. */
  country: string;
  /** What "completed" means in a WooCommerce shop. */
  completedMeans: 'shipped' | 'delivered';
  /** Encrypted. Shopify gives it; for the others we make it. */
  secret: string;
  createdAt: string;
  /** The last call the store signed correctly, and the last that was not. */
  calledAt?: string;
  refusedAt?: string;
}

export interface StepSetting {
  enabled: boolean;
  templateId: string;
  params: string[];
}

export type StoreResult = 'sent' | 'failed' | 'test';
export interface StoreEntry {
  id: string;
  at: string;
  event: OrderEvent;
  number: string;
  /** Only the end of the phone number. */
  to: string;
  result: StoreResult;
  note?: string;
}

/** Who an order belongs to: a parcel often comes without the phone number. */
export interface OrderPerson {
  orderId: string;
  phone: string;
  name: string;
  at: string;
}

export interface StoreFile {
  store: StoreConnection | null;
  steps: Partial<Record<OrderEvent, StepSetting>>;
  /** The order steps already dealt with (key to time). */
  done: Record<string, string>;
  people: OrderPerson[];
  recent: StoreEntry[];
}

export const EMPTY_STORE: StoreFile = { store: null, steps: {}, done: {}, people: [], recent: [] };

const KEEP_MS = 60 * 24 * 3_600_000;
const MAX_DONE = 5000;
const MAX_PEOPLE = 3000;
const MAX_RECENT = 50;
const MAX_NAME = 60;

const isKind = (value: unknown): value is StoreKind => STORE_KINDS.some((k) => k === value);
const isEvent = (value: unknown): value is OrderEvent => ORDER_EVENTS.some((e) => e === value);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

export function parseStoreFile(raw: unknown): StoreFile {
  if (!isRecord(raw)) throw new Error('whatsapp-store.json must be an object');
  const s = raw['store'];
  let store: StoreConnection | null = null;
  if (isRecord(s)) {
    if (typeof s['id'] !== 'string' || !isKind(s['kind']) || typeof s['name'] !== 'string' || !isStoreCountry(s['country']) || typeof s['secret'] !== 'string' || !isTime(s['createdAt'])) throw new Error('whatsapp-store.json: "store" is not valid');
    store = {
      id: s['id'],
      kind: s['kind'],
      name: s['name'],
      country: s['country'],
      completedMeans: s['completedMeans'] === 'delivered' ? 'delivered' : 'shipped',
      secret: s['secret'],
      createdAt: s['createdAt'],
      ...(isTime(s['calledAt']) ? { calledAt: s['calledAt'] } : {}),
      ...(isTime(s['refusedAt']) ? { refusedAt: s['refusedAt'] } : {}),
    };
  }
  const steps: StoreFile['steps'] = {};
  if (isRecord(raw['steps'])) {
    for (const [event, step] of Object.entries(raw['steps'])) if (isEvent(event) && isRecord(step) && typeof step['templateId'] === 'string') steps[event] = { enabled: step['enabled'] === true, templateId: step['templateId'], params: strings(step['params']) };
  }
  const list = <T>(value: unknown, ok: (e: Record<string, unknown>) => boolean): T[] => (Array.isArray(value) ? value.filter((e) => isRecord(e) && isTime(e['at']) && ok(e)) : []) as T[];
  return {
    store,
    steps,
    done: isRecord(raw['done']) ? Object.fromEntries(Object.entries(raw['done']).filter((e): e is [string, string] => isTime(e[1]))) : {},
    people: list<OrderPerson>(raw['people'], (e) => typeof e['orderId'] === 'string' && typeof e['phone'] === 'string' && typeof e['name'] === 'string'),
    recent: list<StoreEntry>(raw['recent'], (e) => typeof e['id'] === 'string' && isEvent(e['event']) && typeof e['number'] === 'string' && typeof e['to'] === 'string' && typeof e['result'] === 'string'),
  };
}

/** Letters and digits only: WooCommerce rewrites other characters in a secret, and its signatures then never match. */
export function newSecret(): string {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  return Array.from({ length: 40 }, () => letters[randomInt(letters.length)]).join('');
}

/**
 * Connects a store, or changes its name and country. Another kind of store starts afresh, with a new address and code. `made` is a code we made,
 * to be shown once; `lock` encrypts.
 */
export function setStore(file: StoreFile, input: Record<string, unknown>, lock: (secret: string) => string, now: number): { file: StoreFile; made: string | null } {
  const { kind, country } = input;
  if (!isKind(kind)) throw new CrmError('Choose Shopify, WooCommerce or a custom-built website.');
  const name = typeof input['name'] === 'string' ? input['name'].replace(/[\p{Cc}\s]+/gu, ' ').trim() : '';
  if (!name || name.length > MAX_NAME) throw new CrmError(`Give the store's name, up to ${MAX_NAME} characters.`);
  if (!isStoreCountry(country)) throw new CrmError('Choose the country of the store.');
  const typed = typeof input['secret'] === 'string' ? input['secret'].trim() : '';
  if (typed && !/^[\x21-\x7e]{16,128}$/.test(typed)) throw new CrmError('That is not a signing code. Copy it again from Shopify: Settings, Notifications, Webhooks.');
  const completedMeans = input['completedMeans'] === 'delivered' ? 'delivered' : 'shipped';
  const same = file.store?.kind === kind ? file.store : null;
  if (kind === 'shopify' && !typed && !same) throw new CrmError('Paste the signing code Shopify shows under Webhooks.');
  if (same) return { file: { ...file, store: { ...same, name, country, completedMeans, ...(kind === 'shopify' && typed ? { secret: lock(typed) } : {}) } }, made: null };
  const made = kind === 'shopify' ? null : newSecret();
  const store: StoreConnection = { id: randomBytes(16).toString('hex'), kind, name, country, completedMeans, secret: lock(made ?? typed), createdAt: new Date(now).toISOString() };
  // The steps stay as they were: the messages do not depend on the kind of store.
  return { file: { ...EMPTY_STORE, steps: file.steps, store }, made };
}

const connected = (file: StoreFile): StoreConnection => {
  if (!file.store) throw new CrmError('Connect your online store first.', 409);
  return file.store;
};

export function renewSecret(file: StoreFile, lock: (secret: string) => string): { file: StoreFile; made: string } {
  const store = connected(file);
  if (store.kind === 'shopify') throw new CrmError('Shopify makes this code itself. Paste the new one here.');
  const made = newSecret();
  return { file: { ...file, store: { ...store, secret: lock(made) } }, made };
}

/** Switches one order step on or off. Switching off keeps the template and values, so it can be switched on again as it was. */
export function setStep(file: StoreFile, crm: CrmFile, input: Record<string, unknown>): StoreFile {
  connected(file);
  const { event } = input;
  if (!isEvent(event)) throw new CrmError('That order step does not exist.');
  const current = file.steps[event];
  const enabled = input['enabled'] === true;
  if (!enabled && input['templateId'] === undefined) return current ? { ...file, steps: { ...file.steps, [event]: { ...current, enabled: false } } } : file;
  const { template, params } = cleanUtilityChoice(crm, input['templateId'] ?? current?.templateId, input['params'] ?? current?.params);
  const wrong = params.flatMap(unknownFields);
  if (wrong.length) throw new CrmError(`There is no order detail called $${wrong[0]}.`);
  return { ...file, steps: { ...file.steps, [event]: { enabled, templateId: template.id, params } } };
}

export const removeStore = (file: StoreFile): StoreFile => ({ ...EMPTY_STORE, steps: Object.fromEntries(Object.entries(file.steps).map(([event, step]) => [event, { ...step, enabled: false }])) });

export const sendsOrders = (file: StoreFile): boolean => file.store !== null && Object.values(file.steps).some((s) => s.enabled);

export const personOf = (file: StoreFile, orderId: string): OrderPerson | undefined => file.people.find((p) => p.orderId === orderId);

export const rememberPerson = (file: StoreFile, person: OrderPerson, now: number): StoreFile => ({
  ...file,
  people: [...file.people.filter((p) => p.orderId !== person.orderId && now - Date.parse(p.at) < KEEP_MS), person].slice(-MAX_PEOPLE),
});

/** Takes an order step for sending; null when it was taken before. */
export function takeStep(file: StoreFile, key: string, now: number): StoreFile | null {
  if (Object.hasOwn(file.done, key)) return null;
  const kept = Object.entries(file.done).filter(([, at]) => now - Date.parse(at) < KEEP_MS);
  return { ...file, done: Object.fromEntries([...kept, [key, new Date(now).toISOString()]].slice(-MAX_DONE)) };
}

export function releaseStep(file: StoreFile, key: string): StoreFile {
  const { [key]: _gone, ...done } = file.done;
  return { ...file, done };
}

/** Newest first. */
export const noteEntry = (file: StoreFile, entry: Omit<StoreEntry, 'id'>): StoreFile => ({ ...file, recent: [{ id: randomUUID(), ...entry }, ...file.recent].slice(0, MAX_RECENT) });
