import { isSafeReturnUrl } from './facebook-flow.js';
import { readCookie } from './security.js';

/**
 * Where a customer sent by a product goes back to, kept longer than the connection itself. The connection's own cookie ends after 30
 * minutes and took the return address with it, so a customer who was slow on the network's page was left on a page of this site. This
 * cookie holds the address and nothing else: it cannot finish a connection. It is only ever set from a signed link.
 */
const TTL_SECONDS = 24 * 60 * 60;

const nameOf = (connectCookie: string): string => `${connectCookie}_back`;
const insecure = (): boolean => process.env['COOKIE_INSECURE'] === '1';
const attributes = (secure: boolean, maxAge: number): string => `HttpOnly; ${secure ? 'Secure; ' : ''}SameSite=Lax; Path=/api; Max-Age=${maxAge}`;

export const clearedReturnCookie = (connectCookie: string, secure = !insecure()): string => `${nameOf(connectCookie)}=; ${attributes(secure, 0)}`;

/** Remembers the address beside the named connection cookie; a connection with none clears an earlier one, so it is never used for the wrong link. */
export function returnCookie(connectCookie: string, returnUrl: string | null, secure = !insecure()): string {
  if (returnUrl === null) return clearedReturnCookie(connectCookie, secure);
  if (!isSafeReturnUrl(returnUrl)) throw new Error('not a valid return address');
  return `${nameOf(connectCookie)}=${Buffer.from(returnUrl).toString('base64url')}; ${attributes(secure, TTL_SECONDS)}`;
}

/** The remembered address, or null when there is none or it is not a safe one. */
export function backUrl(request: Request, connectCookie: string): string | null {
  const value = readCookie(request.headers.get('cookie'), nameOf(connectCookie));
  if (!value) return null;
  const url = Buffer.from(value, 'base64url').toString('utf8');
  return isSafeReturnUrl(url) ? url : null;
}
