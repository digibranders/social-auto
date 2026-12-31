/**
 * GET /api/facebook-start?brand=<client>                         (a signed-in team member connecting a client's Pages)
 * GET /api/facebook-start?invite=<link made by a product or the dashboard>   (a customer connecting their own Pages)
 * GET /api/facebook-start?brand=<client>&mode=same|different   (a team member: the Facebook login must be the one used for paid ads, or must not be)
 * Sends the person to Facebook to approve the Pages for one client.
 */
import { attachInvite } from '../../lib/connect-guard.js';
import { connectLog } from '../../lib/connect-log.js';
import { authorizeLink, callbackUrl, CONNECT_COOKIE, connectCookie, isBrand, modeCookieFor, newState } from '../../lib/facebook-flow.js';
import { verifyInvite } from '../../lib/linkedin-flow.js';
import { isSignedIn } from '../../lib/security.js';

/** Remembers the choice of Facebook account across the trip to Facebook (read again in facebook-callback.ts). */
export const FACEBOOK_MODE_COOKIE = 'fb_mode';

const page = (status: number, message: string): Response =>
  new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

export function GET(request: Request): Response {
  const appId = process.env['FACEBOOK_APP_ID'];
  if (!appId) {
    connectLog({ platform: 'facebook', step: 'start', result: 'failed', reason: 'not-configured' });
    return page(503, 'Facebook is not configured');
  }

  const params = new URL(request.url).searchParams;
  // Links made in the dashboard are signed with the session secret; links a product asks for, with INVITE_SECRET.
  const token = params.get('invite');
  const invited = verifyInvite(token, process.env['SESSION_SECRET'], Date.now()) ?? verifyInvite(token, process.env['INVITE_SECRET'], Date.now());
  let brand: string | null = invited?.brand ?? null;
  if (!brand) {
    if (params.has('invite')) return page(410, 'This link has expired or is not valid. Ask for a new one.');
    if (!isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) return Response.redirect(new URL('/login', request.url), 302);
    const asked = params.get('brand');
    if (!isBrand(asked)) return page(400, 'Invalid client');
    brand = asked;
  }

  const state = newState();
  const configId = process.env['FACEBOOK_CONFIG_ID'];
  const link = authorizeLink({ appId, redirectUri: callbackUrl(request), state, ...(configId ? { configId } : {}) });
  connectLog({ platform: 'facebook', step: 'start', via: invited ? 'invite' : 'team', brand });
  const response = attachInvite(new Response(null, {
    status: 302,
    headers: { Location: link, 'Set-Cookie': connectCookie(state, brand, invited?.returnUrl ?? null), 'Cache-Control': 'no-store' },
  }), token, { cookie: CONNECT_COOKIE, returnUrl: invited?.returnUrl ?? null });
  // Only a team member may ask for the same/different check; a customer's own link never carries it.
  const asked = params.get('mode');
  // Every start sets or clears the choice, so one made earlier can never apply to a later connection.
  response.headers.append('Set-Cookie', !invited && (asked === 'same' || asked === 'different') ? modeCookieFor(FACEBOOK_MODE_COOKIE, asked) : `${FACEBOOK_MODE_COOKIE}=; HttpOnly; Path=/api; Max-Age=0`);
  return response;
}
