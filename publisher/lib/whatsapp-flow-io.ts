/**
 * The pure helpers of the steps that reach outside (Web Request, Add Row to Sheet, Find Row in Sheet): putting variables into an address
 * or a JSON body safely, reading a value out of an answer by a path, and the checks the publish check uses. No I/O here.
 */
import { isIP } from 'node:net';
import { isPublicIp } from './whatsapp-net.js';

/** A saved answer or a found cell is kept as text of at most this many characters. */
export const MAX_ANSWER = 500;
export const MAX_URL_LENGTH = 2000;

const VAR = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
const lookup = (vars: Readonly<Record<string, string>>, key: string): string => (Object.hasOwn(vars, key) ? (vars[key] as string) : '');

/** The part of an address up to the end of its host (the "authority"), and the rest. */
function splitAddress(address: string): { origin: string; rest: string } {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*)(.*)$/s.exec(address);
  return match ? { origin: match[1] as string, rest: match[2] as string } : { origin: address, rest: '' };
}

/**
 * Fills {{variables}} into an address, encoded so a value can never change the shape of it. Variables are allowed after the host only:
 * one in the host (or right at its end, where it could extend it) gives null, so no request is made.
 */
export function fillUrl(template: string, vars: Readonly<Record<string, string>>): string | null {
  const { origin, rest } = splitAddress(template);
  if (origin.includes('{{')) return null;
  if (/^\{\{/.test(rest)) return null;
  return `${origin}${rest.replace(VAR, (_m, key: string) => encodeURIComponent(lookup(vars, key)))}`;
}

/** Fills {{variables}} into a JSON body as the inside of a JSON text: quotes, line breaks and braces in a value stay text. */
export function fillBody(template: string, vars: Readonly<Record<string, string>>): string {
  return template.replace(VAR, (_m, key: string) => JSON.stringify(lookup(vars, key)).slice(1, -1));
}

/** Why a web address cannot be used, as a plain sentence for the publish check, or null when it looks fine. The real request checks it all again. */
export function checkTemplateUrl(template: string): string | null {
  if (!template.trim()) return 'has no web address.';
  if (template.length > MAX_URL_LENGTH) return 'has a web address that is too long.';
  const { origin } = splitAddress(template);
  if (!/^https:\/\//i.test(template)) return 'must use a web address that starts with https://.';
  if (origin.includes('{{')) return 'has {{variables}} in the host name of the address. Use them only after the host, in the path or the query.';
  let url: URL;
  try {
    url = new URL(template.replace(VAR, 'x'));
  } catch {
    return 'has a web address that is not valid.';
  }
  if (url.username !== '' || url.password !== '') return 'has an address with a user name or password, which is not allowed.';
  if (url.port !== '' && url.port !== '443') return 'has an address with a port other than the standard one, which is not allowed.';
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || (isIP(host) !== 0 && !isPublicIp(host))) return 'has an address to a machine that is not on the public internet, which is not allowed.';
  return null;
}

const SEGMENT = /^[A-Za-z0-9_-]{1,40}$/;
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);

/** A path such as data.id or items.0.name. */
export const isPath = (path: string): boolean => path.length > 0 && path.length <= 100 && path.split('.').every((s) => SEGMENT.test(s) && !FORBIDDEN.has(s));

/** The value at a path of an answer, as text of at most MAX_ANSWER characters; empty when it is not there. */
export function readPath(value: unknown, path: string): string {
  if (!isPath(path)) return '';
  let current: unknown = value;
  for (const segment of path.split('.')) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return '';
      current = current[Number(segment)];
    } else if (typeof current === 'object' && current !== null) {
      if (!Object.hasOwn(current, segment)) return '';
      current = (current as Record<string, unknown>)[segment];
    } else return '';
  }
  if (current === undefined || current === null) return '';
  const text = typeof current === 'string' ? current : typeof current === 'object' ? JSON.stringify(current) : String(current);
  return text.slice(0, MAX_ANSWER);
}

export const isColumn = (value: string): boolean => /^[A-Za-z]{1,2}$/.test(value);

/** A (zero based) number for a column letter: A is 0, Z is 25, AA is 26. */
export function columnIndex(letter: string): number {
  return [...letter.toUpperCase()].reduce((total, ch) => total * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
}
