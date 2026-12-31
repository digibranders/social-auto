/**
 * GET /api/facebook-callback?code=...&state=...
 * Where Facebook sends the person back. Checks the state against the cookie, hands the one-time code to the
 * publisher (which swaps it for Page tokens and stores them encrypted). Where the person lands afterwards is
 * decided in lib/connect-result.ts.
 */
import { guardFor, refusal } from '../../lib/connect-guard.js';
import { connectLog, type ConnectLogFields, type ConnectReason } from '../../lib/connect-log.js';
import { backUrl, clearedReturnCookie } from '../../lib/connect-return.js';
import { describeError } from '../../lib/http.js';
import { callbackUrl, clearedConnectCookie, CONNECT_COOKIE, parseConnectCookie, readModeCookie, statesMatch } from '../../lib/facebook-flow.js';
import { finishConnect, type Outcome } from '../../lib/connect-result.js';
import { isSignedIn, readCookie } from '../../lib/security.js';

const TIMEOUT_MS = 25_000;

/** Same as FACEBOOK_MODE_COOKIE in facebook-start.ts (not imported, so the two stay independent of each other's imports). */
const MODE_COOKIE = 'fb_mode';

/** The choice of Facebook account was not met: a signed-in team member goes back to the client with the reason. */
function wrongAccount(request: Request, reason: 'WRONG_ACCOUNT' | 'SAME_ACCOUNT', brand: string): Response | null {
  if (!isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) return null;
  const response = new Response(null, { status: 302, headers: { Location: new URL(`/?facebook=failed&reason=${reason}#/client/${brand}/channels`, request.url).toString(), 'Cache-Control': 'no-store' } });
  response.headers.append('Set-Cookie', clearedConnectCookie());
  response.headers.append('Set-Cookie', `${MODE_COOKIE}=; HttpOnly; Path=/api; Max-Age=0`);
  return response;
}

const finish = (request: Request, outcome: Outcome, brand?: string, returnUrl: string | null = null, heldBy?: string): Response =>
  finishConnect({ request, platform: 'facebook', outcome, clearCookie: clearedConnectCookie(), extraCookies: [clearedReturnCookie(CONNECT_COOKIE)], ...(brand ? { brand } : {}), returnUrl: returnUrl ?? backUrl(request, CONNECT_COOKIE), ...(heldBy ? { heldBy } : {}) });

/** Writes what was decided to the server log, with the reason when it was not a success. */
const record = (outcome: Outcome, reason?: ConnectReason, extra: Pick<ConnectLogFields, 'brand' | 'status' | 'providerError'> = {}): void =>
  connectLog({ platform: 'facebook', step: 'callback', result: outcome, ...(reason ? { reason } : {}), ...extra });

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const saved = parseConnectCookie(readCookie(request.headers.get('cookie'), CONNECT_COOKIE));
  const providerError = params.get('error');
  if (providerError) {
    const reason = params.get('error_reason');
    record('denied', 'meta-error', { providerError: reason ? `${providerError}:${reason}` : providerError, ...(saved ? { brand: saved.brand } : {}) });
    return finish(request, 'denied', undefined, saved?.returnUrl ?? null);
  }

  const code = params.get('code');
  // No cookie at all means the 30 minutes ran out (or the page was reopened in another browser).
  if (!saved) {
    record('expired', 'no-cookie');
    return finish(request, 'expired');
  }
  if (!code) {
    record('failed', 'no-code', { brand: saved.brand });
    return finish(request, 'failed', undefined, saved.returnUrl);
  }
  if (!statesMatch(params.get('state'), saved.state)) {
    record('failed', 'state-mismatch', { brand: saved.brand });
    return finish(request, 'failed', undefined, saved.returnUrl);
  }

  const target = process.env['EDIT_URL'];
  const secret = process.env['EDIT_SECRET'];
  if (!target || !secret) {
    record('failed', 'not-configured', { brand: saved.brand });
    return finish(request, 'failed', undefined, saved.returnUrl);
  }

  try {
    const response = await fetch(new URL('/api/facebook-connect', target), {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, redirectUri: callbackUrl(request), brand: saved.brand, mode: readModeCookie(request, MODE_COOKIE), ...guardFor(request) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 409) {
      const answer = (await response.clone().json().catch(() => null)) as { code?: unknown } | null;
      if (answer?.code === 'WRONG_ACCOUNT' || answer?.code === 'SAME_ACCOUNT') {
        record('failed', 'publisher-refused', { brand: saved.brand, status: response.status });
        const sent = wrongAccount(request, answer.code, saved.brand);
        if (sent) return sent;
      }
    }
    const refused = await refusal(response);
    if (refused) {
      record('inuse', 'publisher-refused', { brand: saved.brand, status: response.status });
      return finish(request, 'inuse', saved.brand, saved.returnUrl, refused.heldBy);
    }
    // The person approved, but gave nothing we can post to: the publisher's 422.
    if (response.status === 422) {
      record('nopage', 'publisher-refused', { brand: saved.brand, status: response.status });
      return finish(request, 'nopage', saved.brand, saved.returnUrl);
    }
    if (!response.ok) console.error(`facebook-connect answered ${response.status}`);
    record(response.ok ? 'connected' : 'failed', response.ok ? undefined : 'publisher-failed', { brand: saved.brand, status: response.status });
    return finish(request, response.ok ? 'connected' : 'failed', saved.brand, saved.returnUrl);
  } catch (error) {
    console.error(describeError(error));
    record('failed', 'exception', { brand: saved.brand });
    return finish(request, 'failed', undefined, saved.returnUrl);
  }
}
