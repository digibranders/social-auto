/**
 * How much the flows of one client used their connections lately, so a runaway flow cannot hammer someone else's server or fill a sheet:
 * web requests per hour and sheet rows per day. Pure; the runner (whatsapp-connector-run.ts) keeps the file per client.
 */
/** Web requests one client's flows may make in an hour. */
export const HTTP_HOURLY_CAP = 300;
/** Rows one client's flows may add to sheets in a day unless WHATSAPP_SHEETS_DAILY_CAP says otherwise. */
export const DEFAULT_SHEETS_DAILY_CAP = 2000;

export interface UsageFile {
  http: { hour: string; count: number };
  rows: { day: string; count: number };
}

export const EMPTY_USAGE: UsageFile = { http: { hour: '', count: 0 }, rows: { day: '', count: 0 } };

export const hourKey = (now: number): string => new Date(now).toISOString().slice(0, 13);
export const dayKey = (now: number): string => new Date(now).toISOString().slice(0, 10);

export function sheetsDailyCap(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env['WHATSAPP_SHEETS_DAILY_CAP']);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_SHEETS_DAILY_CAP;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const counter = (raw: unknown, key: string): { [k: string]: string | number } | null => {
  if (!isRecord(raw) || typeof raw[key] !== 'string') return null;
  const count = raw['count'];
  return typeof count === 'number' && Number.isInteger(count) && count >= 0 ? { [key]: raw[key] as string, count } : null;
};

export function parseUsageFile(raw: unknown): UsageFile {
  if (!isRecord(raw)) throw new Error('whatsapp-connector-usage.json must be an object');
  const http = counter(raw['http'], 'hour');
  const rows = counter(raw['rows'], 'day');
  return { http: http ? { hour: http['hour'] as string, count: http['count'] as number } : EMPTY_USAGE.http, rows: rows ? { day: rows['day'] as string, count: rows['count'] as number } : EMPTY_USAGE.rows };
}

/** Counts one web request, or says it is over the hour's limit (and then changes nothing). */
export function takeHttp(file: UsageFile, now: number, cap: number = HTTP_HOURLY_CAP): { file: UsageFile; allowed: boolean } {
  const hour = hourKey(now);
  const used = file.http.hour === hour ? file.http.count : 0;
  return used >= cap ? { file, allowed: false } : { file: { ...file, http: { hour, count: used + 1 } }, allowed: true };
}

/** Counts rows to be written, or says the day's limit would be passed (and then changes nothing). */
export function takeRows(file: UsageFile, count: number, now: number, cap: number = sheetsDailyCap()): { file: UsageFile; allowed: boolean } {
  const day = dayKey(now);
  const used = file.rows.day === day ? file.rows.count : 0;
  return used + count > cap ? { file, allowed: false } : { file: { ...file, rows: { day, count: used + count } }, allowed: true };
}
