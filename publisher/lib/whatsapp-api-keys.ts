/**
 * The API keys a business makes for its own systems. Everything here is pure. A key is 256 random bits behind a recognisable prefix, shown once
 * when it is made; only its SHA-256 is kept (enough for a value with that much randomness). Each key is bound to the product, the customer and the
 * workspace it was made for, so it can never reach another business.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export const API_KEY_PREFIX = 'bbwa_';
export const API_KEY_PATTERN = /^bbwa_[A-Za-z0-9_-]{43}$/;
export const MAX_KEYS_PER_BUSINESS = 3;
export const MAX_KEY_NAME = 60;
/** The largest body of a send with a customer's key. */
export const PUBLIC_SEND_MAX_BYTES = 16 * 1024;

/**
 * Whether a key's business may still use WhatsApp. WHATSAPP_BUSINESSES is Brandbasket's comma list of business ids (the same one its app
 * reads); a business's further brands are "<business>:<brand>". Not set at all means no list is kept here; set but empty means nobody.
 */
export function apiKeyAllowed(key: { product: string; externalId: string }, env: NodeJS.ProcessEnv = process.env): boolean {
  const setting = env['WHATSAPP_BUSINESSES'];
  if (setting === undefined || key.product !== 'brandbasket') return true;
  const business = (key.externalId.split(':')[0] as string).toLowerCase();
  return setting.split(',').some((id) => id.trim().toLowerCase() === business);
}

export interface ApiKey {
  id: string;
  name: string;
  hash: string;
  product: string;
  externalId: string;
  brand: string;
  createdAt: string;
  lastUsedAt?: string;
}

export interface ApiKeysFile {
  keys: ApiKey[];
}

/** What may be shown of a key: never the key or its hash. */
export interface PublicApiKey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export const EMPTY_API_KEYS: ApiKeysFile = { keys: [] };

const hashOf = (key: string): string => createHash('sha256').update(key).digest('hex');

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** A damaged file stops everything rather than being read as "no keys" and saved over. */
export function parseApiKeysFile(raw: unknown): ApiKeysFile {
  const list = (raw as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(list)) throw new Error('the API keys file is not valid');
  return {
    keys: list.map((entry): ApiKey => {
      const e = (entry ?? {}) as Record<string, unknown>;
      const { id, name, hash, product, externalId, brand, createdAt, lastUsedAt } = e;
      if (!text(id) || !text(name) || !text(hash) || !/^[0-9a-f]{64}$/.test(hash) || !text(product) || !text(externalId) || !text(brand) || !text(createdAt)) throw new Error('the API keys file is not valid');
      return { id, name, hash, product, externalId, brand, createdAt, ...(text(lastUsedAt) ? { lastUsedAt } : {}) };
    }),
  };
}

export const keysOfBrand = (file: ApiKeysFile, brand: string): ApiKey[] => file.keys.filter((k) => k.brand === brand);

export const publicKey = (key: ApiKey): PublicApiKey => ({ id: key.id, name: key.name, createdAt: key.createdAt, lastUsedAt: key.lastUsedAt ?? null });

export function createKey(file: ApiKeysFile, owner: { product: string; externalId: string; brand: string }, name: string, now: number): { file: ApiKeysFile; id: string; key: string } {
  const key = `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  const id = randomUUID();
  return { file: { keys: [...file.keys, { id, name, hash: hashOf(key), ...owner, createdAt: new Date(now).toISOString() }] }, id, key };
}

/** The key a caller presented, or null. Every stored hash is compared in constant time. */
export function findKey(file: ApiKeysFile, presented: string): ApiKey | null {
  const wanted = Buffer.from(hashOf(presented), 'hex');
  let found: ApiKey | null = null;
  for (const candidate of file.keys) if (timingSafeEqual(Buffer.from(candidate.hash, 'hex'), wanted)) found = candidate;
  return found;
}
