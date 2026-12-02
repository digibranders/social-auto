import { clearedCookieFor, connectCookieFor, modeCookieFor, parseConnectCookie, readModeCookie } from './facebook-flow.js';

/**
 * The "Connect paid ads" hand-off, for a signed-in team member. Like the Facebook one, a random state and the client are
 * kept in a short-lived cookie and must match on the way back. A second cookie remembers whether the person said "the same
 * Facebook account as posting" or "a different one", so the publisher can check it after they log in.
 */
export const ADS_COOKIE = 'ads_connect';
export const ADS_MODE_COOKIE = 'ads_mode';

export type AdsMode = 'same' | 'different' | 'any';
export const isAdsMode = (value: string | null): value is AdsMode => value === 'same' || value === 'different' || value === 'any';

/** What the person approves for ads. Kept in step with ADS_SCOPES in publisher/lib/ads.ts (a test pins it). */
export const ADS_SCOPES = ['ads_management', 'ads_read', 'business_management', 'pages_show_list', 'pages_read_engagement'] as const;

export const adsCookie = (state: string, brand: string, secure?: boolean): string => connectCookieFor(ADS_COOKIE, state, brand, null, secure);
export const clearedAdsCookie = (secure?: boolean): string => clearedCookieFor(ADS_COOKIE, secure);
export const parseAdsCookie = parseConnectCookie;
export const adsModeCookie = (mode: AdsMode, secure?: boolean): string => modeCookieFor(ADS_MODE_COOKIE, mode, secure);
export const clearedAdsModeCookie = (secure?: boolean): string => clearedCookieFor(ADS_MODE_COOKIE, secure);

/** Where Facebook sends the person back to for ads: this site's callback, on whatever address the request came to. */
export function adsCallbackUrl(request: Request): string {
  const url = new URL(request.url);
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host') ?? url.host;
  const protocol = request.headers.get('x-forwarded-proto')?.split(',')[0] ?? url.protocol.replace(':', '');
  return `${protocol}://${host}/api/ads-callback`;
}

export function adsAuthorizeLink(options: { appId: string; redirectUri: string; state: string; configId?: string; reauthenticate?: boolean }): string {
  const params = new URLSearchParams({ client_id: options.appId, redirect_uri: options.redirectUri, state: options.state, response_type: 'code' });
  if (options.configId) params.set('config_id', options.configId);
  else params.set('scope', ADS_SCOPES.join(','));
  if (options.reauthenticate) params.set('auth_type', 'reauthenticate');
  return `${process.env['FACEBOOK_DIALOG_URL'] ?? 'https://www.facebook.com/v23.0/dialog/oauth'}?${params}`;
}

/** The mode chosen at the start, read back at the callback; missing or odd means no comparison. */
export const adsModeOf = (request: Request): AdsMode => readModeCookie(request, ADS_MODE_COOKIE);
