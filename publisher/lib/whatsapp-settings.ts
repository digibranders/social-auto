/** The workspace's WhatsApp settings: the words that opt a person out, and the time zone send windows are read in. */
import { CrmError, isRecord, text, strings } from './whatsapp-crm-base.js';
import { DEFAULT_OPT_OUT_WORDS } from './whatsapp-crm-contacts.js';
import type { CrmFile } from './whatsapp-crm.js';

export const DEFAULT_TIMEZONE = 'Asia/Kolkata';
export const MAX_OPT_OUT_WORDS = 20;
const MAX_WORD_LENGTH = 40;

export interface WorkspaceSettings {
  /** Always holds "stop". Missing means the words we started with. */
  optOutWords?: string[];
  timezone?: string;
}

function isTimezone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export const timezoneOf = (crm: CrmFile): string => crm.settings?.timezone ?? DEFAULT_TIMEZONE;
export const optOutWordsOf = (crm: CrmFile): readonly string[] => crm.settings?.optOutWords ?? DEFAULT_OPT_OUT_WORDS;

export function parseSettings(raw: unknown): { settings?: WorkspaceSettings } {
  if (!isRecord(raw)) return {};
  const words = strings(raw['optOutWords']);
  const zone = text(raw['timezone']);
  const settings: WorkspaceSettings = { ...(words.length ? { optOutWords: words } : {}), ...(zone && isTimezone(zone) ? { timezone: zone } : {}) };
  return Object.keys(settings).length ? { settings } : {};
}

/** Changes only what is sent. An empty list of words goes back to the ones we started with. "stop" is always kept, and "start" cannot opt anyone out. */
export function setWorkspaceSettings(crm: CrmFile, input: { optOutWords?: unknown; timezone?: unknown }): CrmFile {
  let settings: WorkspaceSettings = { ...crm.settings };
  if (input.optOutWords !== undefined) {
    if (!Array.isArray(input.optOutWords)) throw new CrmError('The opt-out words are a list.');
    const typed = [...new Set(strings(input.optOutWords).map((w) => w.trim().toLowerCase()).filter(Boolean))];
    if (typed.length > MAX_OPT_OUT_WORDS) throw new CrmError(`At most ${MAX_OPT_OUT_WORDS} opt-out words.`);
    if (typed.some((w) => w.length > MAX_WORD_LENGTH)) throw new CrmError(`An opt-out word is at most ${MAX_WORD_LENGTH} characters.`);
    if (typed.includes('start')) throw new CrmError('START brings a person back, so it cannot also opt them out.');
    const { optOutWords: _old, ...rest } = settings;
    const words = typed.includes('stop') || typed.length === 0 ? typed : ['stop', ...typed];
    if (words.length > MAX_OPT_OUT_WORDS) throw new CrmError(`At most ${MAX_OPT_OUT_WORDS} opt-out words, STOP included.`);
    settings = { ...rest, ...(words.length ? { optOutWords: words } : {}) };
  }
  if (input.timezone !== undefined) {
    const zone = text(input.timezone);
    if (!zone || !isTimezone(zone)) throw new CrmError('That time zone is not known.');
    settings = { ...settings, timezone: zone };
  }
  return { ...crm, settings };
}
