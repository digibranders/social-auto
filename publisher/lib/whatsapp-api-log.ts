/**
 * What a business sees of its API calls and of the posts to its events address. Bounded: only the newest entries are kept. Nothing secret is put in:
 * no key, no message values, and a phone number only by its last four digits.
 */
export const MAX_LOG_ENTRIES = 200;

export interface RequestEntry {
  id: string;
  at: string;
  keyId: string;
  keyName: string;
  method: string;
  endpoint: string;
  status: number;
  durationMs: number;
  code?: string;
  template?: string;
  to?: string;
}

export interface DeliveryEntry {
  id: string;
  at: string;
  event: string;
  /** The address without its query, which may hold a token. */
  url: string;
  ok: boolean;
  /** The HTTP status the receiver answered, when it answered. */
  code?: number;
}

export interface ApiLogFile {
  requests: RequestEntry[];
  deliveries: DeliveryEntry[];
}

export const EMPTY_API_LOG: ApiLogFile = { requests: [], deliveries: [] };

export const appendBounded = <T>(list: readonly T[], entry: T): T[] => [...list, entry].slice(-MAX_LOG_ENTRIES);

export const maskPhone = (phone: string): string => `••••${phone.slice(-4)}`;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The log is for looking at, so an entry that cannot be read is left out. */
export function parseApiLogFile(raw: unknown): ApiLogFile {
  const read = <T>(value: unknown, ok: (e: Record<string, unknown>) => boolean): T[] => (Array.isArray(value) ? value.filter((e) => isRecord(e) && typeof e['id'] === 'string' && typeof e['at'] === 'string' && ok(e)).slice(-MAX_LOG_ENTRIES) : []) as T[];
  const file = isRecord(raw) ? raw : {};
  return {
    requests: read<RequestEntry>(file['requests'], (e) => typeof e['status'] === 'number'),
    deliveries: read<DeliveryEntry>(file['deliveries'], (e) => typeof e['event'] === 'string' && typeof e['ok'] === 'boolean'),
  };
}
