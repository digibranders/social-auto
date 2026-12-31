/**
 * GET /api/linkedin-start?invite=<link made in the dashboard>   (a client connecting their own profile)
 * GET /api/linkedin-start?brand=<client>                         (a signed-in team member connecting their own)
 * Sends the person to LinkedIn to approve posting for one client.
 */
import { attachInvite } from '../../lib/connect-guard.js';
import { isBrand, newState } from '../../lib/facebook-flow.js';
import { authorizeLink, callbackUrl, connectCookie, LINKEDIN_COOKIE, pagesOn, verifyInvite } from '../../lib/linkedin-flow.js';
import { isSignedIn } from '../../lib/security.js';

const page = (status: number, message: string): Response =>
  new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

export function GET(request: Request): Response {
  // With company pages switched on, the person approves the second LinkedIn app (the Community Management API) and the pages they administer are connected.
  const pages = pagesOn();
  const clientId = pages ? process.env['LINKEDIN_PAGES_CLIENT_ID'] : process.env['LINKEDIN_CLIENT_ID'];
  if (!clientId) return page(503, 'LinkedIn is not configured');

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
  return attachInvite(new Response(null, {
    status: 302,
    headers: {
      Location: authorizeLink({ clientId, redirectUri: callbackUrl(request), state, ...(pages ? { pages: true } : {}) }),
      'Set-Cookie': connectCookie(state, brand, invited?.returnUrl ?? null),
      'Cache-Control': 'no-store',
    },
  }), token, { cookie: LINKEDIN_COOKIE, returnUrl: invited?.returnUrl ?? null });
}
