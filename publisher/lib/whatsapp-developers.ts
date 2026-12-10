/** Reading and saving a business's API keys and logs, waiting for its turn and trying again against a save made at the same moment. */
import { randomUUID } from 'node:crypto';
import { describeError } from './http.js';
import { inTurn } from './in-turn.js';
import { EditError } from './overrides.js';
import { loadWhatsAppApiKeys, loadWhatsAppApiLog, saveWhatsAppApiKeys, saveWhatsAppApiLog } from './store.js';
import { createKey, findKey, keysOfBrand, MAX_KEY_NAME, MAX_KEYS_PER_BUSINESS, publicKey, type ApiKey, type ApiKeysFile, type PublicApiKey } from './whatsapp-api-keys.js';
import { appendBounded, type ApiLogFile, type DeliveryEntry, type RequestEntry } from './whatsapp-api-log.js';

export class ApiKeyError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = 'ApiKeyError';
    this.status = status;
  }
}

/** One file for all businesses, so a presented key can be looked up without being told whose it is. */
const KEYS_TURN = 'whatsapp:api-keys';
const LAST_USED_STEP_MS = 60_000;

async function retrying<T>(attempt: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await attempt();
    } catch (error) {
      if (error instanceof EditError && error.code === 'CONFLICT' && tries < 4) continue;
      throw error;
    }
  }
}

function changeKeys<T>(change: (file: ApiKeysFile) => { file: ApiKeysFile; extra: T }): Promise<T> {
  return inTurn(KEYS_TURN, () =>
    retrying(async () => {
      const { file, etag } = await loadWhatsAppApiKeys();
      const changed = change(file);
      if (changed.file !== file) await saveWhatsAppApiKeys(changed.file, etag);
      return changed.extra;
    }),
  );
}

export function createApiKey(owner: { product: string; externalId: string; brand: string }, name: unknown, now: number): Promise<{ id: string; key: string }> {
  const clean = typeof name === 'string' ? name.trim() : '';
  if (!clean || clean.length > MAX_KEY_NAME || /\p{Cc}/u.test(clean)) throw new ApiKeyError(400, `Give the key a name of up to ${MAX_KEY_NAME} characters.`);
  return changeKeys((file) => {
    if (keysOfBrand(file, owner.brand).length >= MAX_KEYS_PER_BUSINESS) throw new ApiKeyError(409, `At most ${MAX_KEYS_PER_BUSINESS} API keys. Delete one to make another.`);
    const made = createKey(file, owner, clean, now);
    return { file: made.file, extra: { id: made.id, key: made.key } };
  });
}

/** Revoking removes the key, so it stops working with the next call. */
export function revokeApiKey(brand: string, id: unknown): Promise<null> {
  return changeKeys((file) => {
    if (!keysOfBrand(file, brand).some((k) => k.id === id)) throw new ApiKeyError(404, 'That API key does not exist.');
    return { file: { keys: file.keys.filter((k) => k.id !== id) }, extra: null };
  });
}

/** Read fresh on every call, so a revoked key is refused at once. */
export async function authenticateApiKey(presented: string): Promise<ApiKey | null> {
  const { file } = await loadWhatsAppApiKeys();
  return findKey(file, presented);
}

export async function touchApiKey(id: string, now: number): Promise<void> {
  await changeKeys((file) => {
    const found = file.keys.find((k) => k.id === id);
    if (!found || (found.lastUsedAt && now - Date.parse(found.lastUsedAt) < LAST_USED_STEP_MS)) return { file, extra: null };
    return { file: { keys: file.keys.map((k) => (k.id === id ? { ...k, lastUsedAt: new Date(now).toISOString() } : k)) }, extra: null };
  }).catch((error: unknown) => console.error(`whatsapp api: could not note a key's use: ${describeError(error)}`));
}

/** A log that cannot be written never fails the call it describes. */
async function changeLog(brand: string, change: (file: ApiLogFile) => ApiLogFile): Promise<void> {
  try {
    await inTurn(`whatsapp:api-log:${brand}`, () =>
      retrying(async () => {
        const { file, etag } = await loadWhatsAppApiLog(brand);
        await saveWhatsAppApiLog(brand, change(file), etag);
      }),
    );
  } catch (error) {
    console.error(`whatsapp api: ${brand}: could not write the log: ${describeError(error)}`);
  }
}

export const logRequest = (brand: string, entry: Omit<RequestEntry, 'id'>): Promise<void> =>
  changeLog(brand, (file) => ({ ...file, requests: appendBounded(file.requests, { id: randomUUID(), ...entry }) }));

export const logDelivery = (brand: string, entry: Omit<DeliveryEntry, 'id'>): Promise<void> =>
  changeLog(brand, (file) => ({ ...file, deliveries: appendBounded(file.deliveries, { id: randomUUID(), ...entry }) }));

/** Everything the Developers screen lists, newest first. */
export async function developersView(brand: string): Promise<{ keys: PublicApiKey[]; maxKeys: number; requests: RequestEntry[]; deliveries: DeliveryEntry[] }> {
  const [{ file: keys }, { file: log }] = await Promise.all([loadWhatsAppApiKeys(), loadWhatsAppApiLog(brand)]);
  return { keys: keysOfBrand(keys, brand).map(publicKey), maxKeys: MAX_KEYS_PER_BUSINESS, requests: log.requests.toReversed(), deliveries: log.deliveries.toReversed() };
}
