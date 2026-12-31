/**
 * GET /api/instagram-callback?code=...&state=...
 * Where Instagram sends the person back. The state must match the cookie set when they left. The one-time code goes
 * to the publisher, which swaps it for a token and stores it encrypted. Where the person lands afterwards is
 * decided in lib/connect-result.ts.
 */
import { guardFor, refusal } from '../../lib/connect-guard.js';
import { connectLog, type ConnectLogFields, type ConnectReason } from '../../lib/connect-log.js';
import { backUrl, clearedReturnCookie } from '../../lib/connect-return.js';
import { describeError } from '../../lib/http.js';
import { parseConnectCookie, statesMatch } from '../../lib/facebook-flow.js';
import { callbackUrl, clearedConnectCookie, INSTAGRAM_COOKIE, usesFacebookLogin } from '../../lib/instagram-flow.js';
import { finishConnect, type Outcome } from '../../lib/connect-result.js';
import { readCookie } from '../../lib/security.js';

const TIMEOUT_MS = 25_000;

const finish = (request: Request, outcome: Outcome, brand?: string, returnUrl: string | null = null, heldBy?: string): Response =>
  finishConnect({ request, platform: 'instagram', outcome, clearCookie: clearedConnectCookie(), extraCookies: [clearedReturnCookie(INSTAGRAM_COOKIE)], ...(brand ? { brand } : {}), returnUrl: returnUrl ?? backUrl(request, INSTAGRAM_COOKIE), ...(heldBy ? { heldBy } : {}) });

/** Writes what was decided to the server log, with the reason when it was not a success. */
const record = (outcome: Outcome, reason?: ConnectReason, extra: Pick<ConnectLogFields, 'brand' | 'status' | 'providerError'> = {}): void =>
  connectLog({ platform: 'instagram', step: 'callback', mode: usesFacebookLogin() ? 'facebook' : 'instagram', result: outcome, ...(reason ? { reason } : {}), ...extra });

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const saved = parseConnectCookie(readCookie(request.headers.get('cookie'), INSTAGRAM_COOKIE));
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
    const response = await fetch(new URL('/api/instagram-connect', target), {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, redirectUri: callbackUrl(request), brand: saved.brand, ...guardFor(request) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const refused = await refusal(response);
    if (refused) {
      record('inuse', 'publisher-refused', { brand: saved.brand, status: response.status });
      return finish(request, 'inuse', saved.brand, saved.returnUrl, refused.heldBy);
    }
    // The person approved, but gave nothing we can post to: the publisher's 422.
    if (response.status === 422) {
      record('noaccount', 'publisher-refused', { brand: saved.brand, status: response.status });
      return finish(request, 'noaccount', saved.brand, saved.returnUrl);
    }
    if (!response.ok) console.error(`instagram-connect answered ${response.status}`);
    record(response.ok ? 'connected' : 'failed', response.ok ? undefined : 'publisher-failed', { brand: saved.brand, status: response.status });
    return finish(request, response.ok ? 'connected' : 'failed', saved.brand, saved.returnUrl);
  } catch (error) {
    console.error(describeError(error));
    record('failed', 'exception', { brand: saved.brand });
    return finish(request, 'failed', undefined, saved.returnUrl);
  }
}
