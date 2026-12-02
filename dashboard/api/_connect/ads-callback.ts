/**
 * GET /api/ads-callback?code=...&state=...
 * Where Facebook sends the person back after they approved paid ads. Checks the state against the cookie, hands the
 * one-time code to the publisher (which reads the ad account and Pages and stores the login encrypted), then returns the
 * signed-in team member to the client's page with `?ads=<outcome>`.
 */
import { adsCallbackUrl, adsModeOf, ADS_COOKIE, clearedAdsCookie, clearedAdsModeCookie, parseAdsCookie } from '../../lib/ads-flow.js';
import { statesMatch } from '../../lib/facebook-flow.js';
import { describeError } from '../../lib/http.js';
import { isSignedIn, readCookie } from '../../lib/security.js';

const TIMEOUT_MS = 25_000;

type Outcome = 'connected' | 'denied' | 'expired' | 'failed' | 'wrong-account' | 'same-account' | 'in-use' | 'no-ad-account' | 'no-page';

/** The publisher's coded refusals, as the word the screen shows. */
const REFUSALS: Record<string, Outcome> = {
  WRONG_ACCOUNT: 'wrong-account',
  SAME_ACCOUNT: 'same-account',
  ACCOUNT_IN_USE: 'in-use',
  NO_AD_ACCOUNT: 'no-ad-account',
  NO_PAGE: 'no-page',
};

function back(request: Request, outcome: Outcome, brand?: string): Response {
  const where = brand ? `#/client/${brand}/channels` : '';
  const response = new Response(null, { status: 302, headers: { Location: new URL(`/?ads=${outcome}${where}`, request.url).toString(), 'Cache-Control': 'no-store' } });
  response.headers.append('Set-Cookie', clearedAdsCookie());
  response.headers.append('Set-Cookie', clearedAdsModeCookie());
  return response;
}

export async function GET(request: Request): Promise<Response> {
  if (!isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) return Response.redirect(new URL('/login', request.url), 302);

  const params = new URL(request.url).searchParams;
  const saved = parseAdsCookie(readCookie(request.headers.get('cookie'), ADS_COOKIE));
  if (params.get('error')) return back(request, 'denied', saved?.brand);
  // No cookie means the 30 minutes ran out, or the page was reopened in another browser.
  if (!saved) return back(request, 'expired');
  const code = params.get('code');
  if (!code || !statesMatch(params.get('state'), saved.state)) return back(request, 'failed', saved.brand);

  const target = process.env['EDIT_URL'];
  const secret = process.env['EDIT_SECRET'];
  if (!target || !secret) return back(request, 'failed', saved.brand);

  try {
    const response = await fetch(new URL('/api/ads-connect', target), {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, redirectUri: adsCallbackUrl(request), brand: saved.brand, mode: adsModeOf(request) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) return back(request, 'connected', saved.brand);
    const answer = (await response.json().catch(() => null)) as { code?: unknown } | null;
    const refused = typeof answer?.code === 'string' ? REFUSALS[answer.code] : undefined;
    if (!refused) console.error(`ads-connect answered ${response.status}`);
    return back(request, refused ?? 'failed', saved.brand);
  } catch (error) {
    console.error(describeError(error));
    return back(request, 'failed', saved.brand);
  }
}
