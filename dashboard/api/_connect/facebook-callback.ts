/**
 * GET /api/facebook-callback?code=...&state=...
 * Where Facebook sends the person back. Checks the state against the cookie, hands the one-time code to the
 * publisher (which swaps it for Page tokens and stores them encrypted). Where the person lands afterwards is
 * decided in lib/connect-result.ts.
 */
import { guardFor, refusal } from '../../lib/connect-guard.js';
import { connectLog, type ConnectLogFields, type ConnectReason } from '../../lib/connect-log.js';
import { describeError } from '../../lib/http.js';
import { callbackUrl, clearedConnectCookie, CONNECT_COOKIE, parseConnectCookie, statesMatch } from '../../lib/facebook-flow.js';
import { finishConnect, type Outcome } from '../../lib/connect-result.js';
import { readCookie } from '../../lib/security.js';

const TIMEOUT_MS = 25_000;

const finish = (request: Request, outcome: Outcome, brand?: string, returnUrl: string | null = null, heldBy?: string): Response =>
  finishConnect({ request, platform: 'facebook', outcome, clearCookie: clearedConnectCookie(), ...(brand ? { brand } : {}), returnUrl, ...(heldBy ? { heldBy } : {}) });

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
      body: JSON.stringify({ code, redirectUri: callbackUrl(request), brand: saved.brand, ...guardFor(request) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const refused = await refusal(response);
    if (refused) {
      record('inuse', 'publisher-refused', { brand: saved.brand, status: response.status });
      return finish(request, 'inuse', saved.brand, saved.returnUrl, refused.heldBy);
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
