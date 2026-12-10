/**
 * GET /api/whatsapp-google-callback   Where Google sends the person back after they agreed (or refused) to connect Google Sheets to a client's
 * WhatsApp flows. It is public (Google calls it through the person's browser), so it trusts nothing but its own signed state:
 * the state must be ours, not changed and not expired, and its one-time number must still be waiting in that client's own file (taking it
 * out is what stops a second use). Then the code is exchanged (with the PKCE verifier kept here), the granted scopes must include drive.file,
 * the account's email is read, and the refresh token is saved encrypted. The person is sent back to the dashboard with a plain result:
 *
 *   <dashboard>/#/whatsapp/connectors/<client>/<connected | denied | scope | failed | expired>
 *
 * A state that is not ours gets a plain refusal with no redirect, since it names no client we can trust.
 */
import { encrypt, parseKey } from '../../lib/crypto.js';
import { describeError } from '../../lib/http.js';
import { verifyState } from '../../lib/whatsapp-connect-state.js';
import { addConnection, findConnection, replaceSecret, takePending } from '../../lib/whatsapp-connectors.js';
import { changeConnectors } from '../../lib/whatsapp-connectors-store.js';
import { accountEmail, DRIVE_FILE_SCOPE, exchangeSheetsCode } from '../../lib/whatsapp-sheets.js';
import { CrmError } from '../../lib/whatsapp-crm.js';
import { googleRedirectUri, openVerifier } from '../whatsapp-connectors.js';

export type ConnectResult = 'connected' | 'denied' | 'scope' | 'failed' | 'expired';

const refuse = (): Response => new Response('This link is not valid. Close this tab and start again from the dashboard.', { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

function back(request: Request, brand: string, result: ConnectResult, returnUrl?: string): Response {
  // A product's customer goes back to the product's page with the result; the team goes back to the dashboard.
  if (returnUrl) return new Response(null, { status: 302, headers: { Location: `${returnUrl}${returnUrl.includes('?') ? '&' : '?'}whatsappSheets=${result}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  const dashboard = (process.env['DASHBOARD_ORIGIN'] ?? new URL(request.url).origin).replace(/\/$/, '');
  return new Response(null, { status: 302, headers: { Location: `${dashboard}/#/whatsapp/connectors/${brand}/${result}`, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  let key: Buffer;
  try {
    key = parseKey(process.env['CHANNEL_KEY']);
  } catch {
    return refuse();
  }
  const now = Date.now();
  const state = verifyState(params.get('state') ?? '', key, now);
  if (!state) return refuse();
  const { brand } = state;
  // The number is taken out before anything else, so this sign-in can never be used a second time, whatever happens next.
  const taken = await changeConnectors(brand, (file) => {
    const out = takePending(file, state.nonce, now);
    return { file: out.file, extra: out.found };
  }).catch(() => undefined);
  if (!taken) return back(request, brand, 'expired');
  const code = params.get('code');
  if (params.get('error') !== null) return back(request, brand, params.get('error') === 'access_denied' ? 'denied' : 'failed', taken.returnUrl);
  const clientId = process.env['GOOGLE_CLIENT_ID'];
  const clientSecret = process.env['GOOGLE_CLIENT_SECRET'];
  if (!code || !clientId || !clientSecret) return back(request, brand, 'failed', taken.returnUrl);
  try {
    const signal = AbortSignal.timeout(20_000);
    const tokens = await exchangeSheetsCode({ clientId, clientSecret }, googleRedirectUri(new URL(request.url).origin), code, openVerifier(taken.verifier), signal);
    // Without drive.file the account would let us read nothing we may use: the connection is refused, not kept half-working.
    if (!tokens.scopes.includes(DRIVE_FILE_SCOPE)) return back(request, brand, 'scope', taken.returnUrl);
    const email = await accountEmail(tokens.accessToken, signal);
    const secret = encrypt(tokens.refreshToken, key);
    await changeConnectors(brand, (file) => {
      const target = (taken.connectionId ? findConnection(file, taken.connectionId, 'googleSheets') : undefined) ?? file.connections.find((c) => c.kind === 'googleSheets' && c.meta['email'] === email);
      if (target) return { file: replaceSecret(file, target.id, secret, { email }), extra: null };
      return { file: addConnection(file, { kind: 'googleSheets', label: email, secret, meta: { email } }, now).file, extra: null };
    });
    return back(request, brand, 'connected', taken.returnUrl);
  } catch (error) {
    console.error(`whatsapp google: ${brand}: connecting failed: ${error instanceof CrmError ? error.message : describeError(error)}`);
    return back(request, brand, 'failed', taken.returnUrl);
  }
}
