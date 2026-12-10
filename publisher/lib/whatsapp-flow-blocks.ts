/**
 * The pure helpers of the visual flows' message and question blocks that need more than a line: the list's rows, the answers to Ask Date and
 * Ask URL, the opening hours and the moment kept by Date and Time. No I/O.
 */

export const MAX_LIST_ROWS = 10;
export const MAX_ROW_TITLE = 24;
export const MAX_ROW_DESCRIPTION = 72;
export const MAX_LIST_BUTTON = 20;
export const MAX_SWITCH_CASES = 10;
export const MAX_ASK_KEYWORDS = 20;
export const DEFAULT_TIMEZONE = 'Asia/Kolkata';

export const MEDIA_KINDS = ['image', 'video', 'document', 'audio'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const DATE_FORMATS = ['date', 'time', 'dateTime', 'weekday'] as const;
export type DateFormat = (typeof DATE_FORMATS)[number];

export interface ListRow {
  title: string;
  description: string;
}

export interface OpeningHours {
  timezone: string;
  /** 0 is Sunday. */
  days: readonly number[];
  /** HH:MM, 24 hours. A `to` before `from` runs past midnight into the next day. */
  from: string;
  to: string;
}

export const isTimezone = (zone: string): boolean => {
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

export const isClock = (value: string): boolean => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/** The calendar date, clock and weekday of a moment in a time zone; an unknown zone reads as the default one. */
function momentIn(zone: string, now: number): { date: string; time: string; weekday: number } {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: isTimezone(zone) ? zone : DEFAULT_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'long' }).formatToParts(new Date(now));
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  return { date: `${part('year')}-${part('month')}-${part('day')}`, time: `${part('hour')}:${part('minute')}`, weekday: WEEKDAYS.indexOf(part('weekday') as (typeof WEEKDAYS)[number]) };
}

export function isOpenAt(hours: OpeningHours, now: number): boolean {
  const { time, weekday } = momentIn(hours.timezone, now);
  const { from, to, days } = hours;
  if (from < to) return days.includes(weekday) && time >= from && time < to;
  // Past midnight: the evening belongs to its own day, the early hours to the day before.
  return (days.includes(weekday) && time >= from) || (days.includes((weekday + 6) % 7) && time < to);
}

export function dateTimeValue(format: DateFormat, zone: string, now: number): string {
  const { date, time, weekday } = momentIn(zone, now);
  if (format === 'time') return time;
  if (format === 'weekday') return WEEKDAYS[weekday] ?? '';
  return format === 'dateTime' ? `${date} ${time}` : date;
}

/** A date a person typed, as YYYY-MM-DD: either that, or day first (12/01/2027, 12-1-2027, 12.1.2027). Null for a date that does not exist. */
export function readDate(answer: string): string | null {
  const text = answer.trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  const dayFirst = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(text);
  if (!iso && !dayFirst) return null;
  const year = Number(iso ? iso[1] : dayFirst?.[3]);
  const month = Number(iso ? iso[2] : dayFirst?.[2]);
  const day = Number(iso ? iso[3] : dayFirst?.[1]);
  const made = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || made.getUTCFullYear() !== year || made.getUTCMonth() !== month - 1 || made.getUTCDate() !== day) return null;
  return made.toISOString().slice(0, 10);
}

/** A web address a person typed (http or https), as it was typed. It is only kept, never fetched. */
export function readUrl(answer: string): string | null {
  const text = answer.trim();
  if (text.length > 500 || /\s/.test(text)) return null;
  try {
    const url = new URL(text);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname.includes('.') ? text : null;
  } catch {
    return null;
  }
}

/** A latitude or longitude written in a step, or null. */
export function readCoordinate(value: string, limit: 90 | 180): number | null {
  const text = value.trim();
  if (!/^-?\d{1,3}(\.\d+)?$/.test(text)) return null;
  const number = Number(text);
  return Math.abs(number) <= limit ? number : null;
}
