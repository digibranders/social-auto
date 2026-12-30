/**
 * Completing a phone number that was typed the way people type it at home. A shop's customers rarely add the country code, and WhatsApp needs it.
 * Only a number that fits its country's length is completed: a wrong guess would send one person's order to a stranger.
 */

/** Calling code, then how many digits a mobile number has after it. */
const COUNTRIES: Readonly<Record<string, readonly [code: string, ...lengths: number[]]>> = {
  AE: ['971', 9],
  AU: ['61', 9],
  BD: ['880', 10],
  BH: ['973', 8],
  BR: ['55', 10, 11],
  CA: ['1', 10],
  DE: ['49', 10, 11],
  ES: ['34', 9],
  FR: ['33', 9],
  GB: ['44', 10],
  ID: ['62', 9, 10, 11],
  IE: ['353', 9],
  IN: ['91', 10],
  IT: ['39', 9, 10],
  KE: ['254', 9],
  KW: ['965', 8],
  LK: ['94', 9],
  MX: ['52', 10],
  MY: ['60', 9, 10],
  NG: ['234', 10],
  NL: ['31', 9],
  NP: ['977', 10],
  NZ: ['64', 8, 9, 10],
  OM: ['968', 8],
  PH: ['63', 10],
  PK: ['92', 10],
  QA: ['974', 8],
  SA: ['966', 9],
  SG: ['65', 8],
  TH: ['66', 9],
  US: ['1', 10],
  ZA: ['27', 9],
};

export const isStoreCountry = (value: unknown): value is string => typeof value === 'string' && Object.hasOwn(COUNTRIES, value);

const FULL = /^[1-9]\d{6,14}$/;

/** The number in digits with its country code, or null when it cannot be told which country it belongs to. */
export function fullNumber(raw: unknown, country: string): string | null {
  if (typeof raw !== 'string') return null;
  const typed = raw.trim();
  const digits = typed.replace(/\D/g, '');
  if (typed.startsWith('+')) return FULL.test(digits) ? digits : null;
  if (digits.startsWith('00')) return FULL.test(digits.slice(2)) ? digits.slice(2) : null;
  const known = Object.hasOwn(COUNTRIES, country) ? COUNTRIES[country] : undefined;
  if (!known) return null;
  const [code, ...lengths] = known;
  const local = digits.replace(/^0/, '');
  if (lengths.includes(local.length)) return `${code}${local}`;
  return digits.startsWith(code) && lengths.includes(digits.length - code.length) ? digits : null;
}
