/**
 * How many brands (workspaces) one product customer may have under one login: a number up to the ceiling, or no limit.
 * The default and a per-customer value live in one small record in the store, with a log of every change.
 */
import { groupOf, MAX_NAME_LENGTH, type AddedClient, type ClientsFile } from './clients.js';
import { EditError } from './overrides.js';

/** The highest number of brands that can be set; above it there is only "no limit". */
export const BRANDS_CEILING = 100;
/** The value that stands for no limit. It is a number, so an app that only knows numbers still sees plenty of room. */
export const UNLIMITED_BRANDS = 1_000_000;
/** Every customer may hold this many workspaces, archived ones included, however few brands they are allowed. */
const MIN_WORKSPACES_PER_GROUP = 8;
export const DEFAULT_BRANDS = 1;
const MAX_LOG = 500;

export interface BrandChange {
  at: string;
  /** Who changed it (the staff dashboard has one login, so this is a short fixed name). */
  by: string;
  /** "default" or "<product>:<group>". */
  what: string;
  old: number | null;
  new: number | null;
}

export interface BrandSettings {
  defaultBrands: number;
  /** Per customer, by "<product>:<group>". */
  groups: Record<string, number>;
  /** The customer's own (business) name as their product gave it, by "<product>:<group>". Only for the staff screen; a brand's name is its workspace's. */
  names: Record<string, string>;
  log: BrandChange[];
}

export const NO_BRAND_SETTINGS: BrandSettings = { defaultBrands: DEFAULT_BRANDS, groups: {}, names: {}, log: [] };

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && ((value >= 1 && value <= BRANDS_CEILING) || value === UNLIMITED_BRANDS);
const COUNT_WORDS = `a whole number from 1 to ${BRANDS_CEILING}, or ${UNLIMITED_BRANDS} for no limit`;

export const isUnlimited = (allowed: number): boolean => allowed === UNLIMITED_BRANDS;

/** The most workspaces (archived or not) a customer's group can hold, so putting brands away and making new ones cannot dodge the limit. */
export const maxWorkspacesFor = (allowed: number): number => (isUnlimited(allowed) ? Infinity : Math.max(MIN_WORKSPACES_PER_GROUP, allowed * 2));

/** Reads the stored record. A value that is neither a number up to the ceiling nor "no limit" is an error, never trusted. */
export function parseBrandSettings(raw: unknown): BrandSettings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('brands.json must be an object');
  const r = raw as Record<string, unknown>;
  const defaultBrands = r['defaultBrands'] ?? DEFAULT_BRANDS;
  if (!isCount(defaultBrands)) throw new Error(`brands.json defaultBrands must be ${COUNT_WORDS}`);
  const groups = r['groups'] ?? {};
  if (typeof groups !== 'object' || groups === null || Array.isArray(groups)) throw new Error('brands.json groups must be an object');
  for (const [key, value] of Object.entries(groups)) if (!isCount(value)) throw new Error(`brands.json groups["${key}"] must be ${COUNT_WORDS}`);
  // A name is only a label, so an odd one is left out and never stops the limits from being read.
  const names = typeof r['names'] === 'object' && r['names'] !== null ? Object.entries(r['names']).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1] !== '') : [];
  const log = r['log'] ?? [];
  if (!Array.isArray(log)) throw new Error('brands.json log must be a list');
  return { defaultBrands, groups: { ...(groups as Record<string, number>) }, names: Object.fromEntries(names), log: log.filter((e): e is BrandChange => typeof e === 'object' && e !== null && typeof (e as BrandChange).at === 'string').slice(-MAX_LOG) };
}

export const groupKey = (product: string, group: string): string => `${product}:${group}`;

/** How many brands this customer may have now. */
export const brandsAllowed = (settings: BrandSettings, product: string, group: string): number => settings.groups[groupKey(product, group)] ?? settings.defaultBrands;

/** The brands that count against the allowance: those not put away. */
export const brandsUsed = (workspaces: readonly Pick<AddedClient, 'archived'>[]): number => workspaces.filter((w) => w.archived !== true).length;

export interface BrandsFeed {
  defaultBrands: number;
  ceiling: number;
  /** The value that means no limit. */
  unlimited: number;
  /** One entry per customer of a product: their business name (the first brand's until the product has given it), their brands oldest first, and how many they may have and have. */
  customers: Array<{ product: string; group: string; name: string; brands: Array<{ name: string; archived: boolean }>; brandsAllowed: number; brandsUsed: number; brandsTotal: number; custom: boolean }>;
  /** The latest changes, newest first. */
  log: BrandChange[];
}

/** What the staff dashboard shows: the default, every product customer with their allowance, and the latest changes. */
export function brandsFeed(settings: BrandSettings, clients: ClientsFile): BrandsFeed {
  const groups = new Map<string, AddedClient[]>();
  for (const c of clients.clients) {
    const group = groupOf(c);
    if (c.product === undefined || group === undefined) continue;
    const key = groupKey(c.product, group);
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const customers = [...groups.entries()].map(([key, members]) => {
    const oldestFirst = [...members].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const first = oldestFirst[0] as AddedClient;
    const product = first.product as string;
    const group = groupOf(first) as string;
    const brands = oldestFirst.map((c) => ({ name: c.name ?? c.brand, archived: c.archived === true }));
    return { product, group, name: settings.names[key] ?? first.name ?? first.brand, brands, brandsAllowed: brandsAllowed(settings, product, group), brandsUsed: brandsUsed(members), brandsTotal: members.length, custom: settings.groups[key] !== undefined };
  });
  return { defaultBrands: settings.defaultBrands, ceiling: BRANDS_CEILING, unlimited: UNLIMITED_BRANDS, customers: customers.sort((a, b) => a.name.localeCompare(b.name)), log: [...settings.log].reverse().slice(0, 20) };
}

const brandsText = (n: number): string => `${n} brand${n === 1 ? '' : 's'}`;

/**
 * Refuses a new brand (or bringing one back) that would go over what the customer is allowed, or over the most workspaces a customer can ever hold.
 * `existing` are the customer's workspaces now; `adding` is false when a brand already in the list is being brought back (it is not new, only counted again).
 */
export function assertRoomForBrand(existing: readonly Pick<AddedClient, 'archived'>[], allowed: number, adding: boolean): void {
  if (brandsUsed(existing) >= allowed) throw new EditError(`You can have ${brandsText(allowed)}. Ask us to allow more.`, 409, 'BRAND_LIMIT_REACHED');
  if (adding && existing.length >= maxWorkspacesFor(allowed)) throw new EditError('This customer has reached the most brands that can ever be set up. Ask us for help.', 409, 'BRAND_LIMIT_REACHED');
}

export class BrandSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrandSettingsError';
  }
}

const logged = (settings: BrandSettings, change: BrandChange): BrandChange[] => [...settings.log, change].slice(-MAX_LOG);

/** The settings with the global default changed (and the change logged). */
export function withDefaultBrands(settings: BrandSettings, value: unknown, by: string, now: number): BrandSettings {
  if (!isCount(value)) throw new BrandSettingsError(`brands allowed must be ${COUNT_WORDS}`);
  if (value === settings.defaultBrands) return settings;
  return { ...settings, defaultBrands: value, log: logged(settings, { at: new Date(now).toISOString(), by, what: 'default', old: settings.defaultBrands, new: value }) };
}

/** The settings with one customer's value changed, or put back to the default with null (and the change logged). */
export function withGroupBrands(settings: BrandSettings, product: string, group: string, value: unknown, by: string, now: number): BrandSettings {
  if (value !== null && !isCount(value)) throw new BrandSettingsError(`brands allowed must be ${COUNT_WORDS}`);
  const key = groupKey(product, group);
  const old = settings.groups[key] ?? null;
  if (value === old) return settings;
  const { [key]: _gone, ...rest } = settings.groups;
  return { ...settings, groups: value === null ? rest : { ...rest, [key]: value }, log: logged(settings, { at: new Date(now).toISOString(), by, what: key, old, new: value }) };
}

/** The settings with a customer's own name kept, trimmed and cut like a brand's. The same settings come back when it is the name already kept. */
export function withCustomerName(settings: BrandSettings, product: string, group: string, name: unknown): BrandSettings {
  const shown = typeof name === 'string' ? name.trim().slice(0, MAX_NAME_LENGTH) : '';
  if (shown === '') throw new EditError('customerName must be some text', 400, 'INVALID_REQUEST');
  const key = groupKey(product, group);
  return settings.names[key] === shown ? settings : { ...settings, names: { ...settings.names, [key]: shown } };
}
