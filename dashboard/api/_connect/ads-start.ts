/**
 * GET /api/ads-start?brand=<client>&mode=same|different|any
 * Sends a signed-in team member to Facebook to approve paid ads (ad account and Page) for one client. `mode` says whether the
 * Facebook login should be the one already used for posting ("same"), another one ("different"), or does not matter ("any").
 * Nothing is created or spent: this only connects.
 */
import { adsAuthorizeLink, adsCallbackUrl, adsCookie, adsModeCookie, isAdsMode } from '../../lib/ads-flow.js';
import { isBrand, newState } from '../../lib/facebook-flow.js';
import { isSignedIn } from '../../lib/security.js';

const page = (status: number, message: string): Response =>
  new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

export function GET(request: Request): Response {
  const appId = process.env['FACEBOOK_APP_ID'];
  if (!appId) return page(503, 'Facebook is not configured');
  if (!isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) return Response.redirect(new URL('/login', request.url), 302);

  const params = new URL(request.url).searchParams;
  const brand = params.get('brand');
  if (!isBrand(brand)) return page(400, 'Invalid client');
  const asked = params.get('mode');
  const mode = asked === null ? 'any' : isAdsMode(asked) ? asked : null;
  if (mode === null) return page(400, 'Invalid choice of Facebook account');

  const state = newState();
  const configId = process.env['FACEBOOK_ADS_CONFIG_ID'];
  const link = adsAuthorizeLink({ appId, redirectUri: adsCallbackUrl(request), state, ...(configId ? { configId } : {}), ...(mode === 'different' ? { reauthenticate: true } : {}) });
  const response = new Response(null, { status: 302, headers: { Location: link, 'Cache-Control': 'no-store' } });
  response.headers.append('Set-Cookie', adsCookie(state, brand));
  response.headers.append('Set-Cookie', adsModeCookie(mode));
  return response;
}
