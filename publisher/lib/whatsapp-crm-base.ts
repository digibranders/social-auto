/** What the parts of the WhatsApp customer book share: the error and the checks on values (see whatsapp-crm.ts). */

/** A phone as a campaign takes it: digits only, 7 to 15 of them. */
export const PHONE_DIGITS = /^\d{7,15}$/;
export const MAX_FALLBACK_LENGTH = 100;

export class CrmError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'CrmError';
    this.status = status;
  }
}

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
export const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
export const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value));
export const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

export const need = (value: unknown, where: string, what: string): string => {
  const found = text(value);
  if (!found) throw new Error(`whatsapp-crm.json: ${where}.${what} is missing`);
  return found;
};
export const when = (value: unknown, where: string, what: string): string => {
  if (!isTime(value)) throw new Error(`whatsapp-crm.json: ${where}.${what} is not a date`);
  return value;
};

const GROUP_NAME = /^[\p{L}\p{N} _-]{1,40}$/u;
export const cleanGroup = (value: unknown): string => {
  const name = text(value);
  if (!name || !GROUP_NAME.test(name)) throw new CrmError('A group name is 1 to 40 letters, numbers, spaces, dashes or underscores.');
  return name;
};

/** Quick-reply buttons: up to three, each short, none repeated. */
export function cleanButtons(value: unknown, max: number): string[] {
  const list = (Array.isArray(value) ? strings(value) : typeof value === 'string' ? value.split(/[,\n]/) : []).map((b) => b.trim()).filter(Boolean);
  if (list.length > 3) throw new CrmError('At most three buttons.');
  if (list.some((b) => b.length > max)) throw new CrmError(`A button can be at most ${max} characters.`);
  if (new Set(list.map((b) => b.toLowerCase())).size !== list.length) throw new CrmError('Two buttons have the same words.');
  return list;
}
