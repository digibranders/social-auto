/**
 * Saves the Facebook Pages a person approved for a client. Called only by the dashboard's server (EDIT_SECRET),
 * which passes on the one-time code Facebook gave after the approval. Page tokens are encrypted before they are
 * stored and are never returned.
 *
 * POST /api/facebook-connect   {"code": "...", "redirectUri": "...", "brand": "brandbasket", "mode"?: "same" | "different" | "any"}
 *
 * The login that approved the Pages is recorded. `mode` compares it with the login used for paid ads: "same" must match,
 * "different" must not (409 WRONG_ACCOUNT / SAME_ACCOUNT). Without a mode, or when no paid ads connection exists, nothing is compared.
 */
import { accountInUse, checkHolders, holderOptions } from '../../lib/channel-holder.js';
import { scheduleData } from '../../lib/schedule-source.js';
import { checkPostingMode, fetchIdentity, isAccountMode } from '../../lib/ads.js';
import { addFacebookPages } from '../../lib/channels.js';
import { parseKey } from '../../lib/crypto.js';
import { describeError, isAuthorized, json, requireEnv } from '../../lib/http.js';
import { exchangeCode, FacebookApiError, listPages, longLivedUserToken } from '../../lib/facebook.js';
import { allBrands } from '../../lib/clients.js';
import { parseSchedule } from '../../lib/schedule.js';
import { loadAds, loadChannels, loadClients, saveChannels, storeConfigured } from '../../lib/store.js';

/** The clients the content job plans posts for. */
const plannedBrands = (): string[] => parseSchedule(scheduleData).map((p) => p.brand ?? 'default');

const MAX_BODY_BYTES = 8 * 1024;

export async function POST(request: Request): Promise<Response> {
  if (!isAuthorized(request, process.env['EDIT_SECRET'])) return json(401, { error: 'unauthorized' });
  if (!storeConfigured()) return json(503, { error: 'storage is not set up' });
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return json(413, { error: 'request too large' });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const { code, redirectUri, brand } = body ?? {};
  if (typeof code !== 'string' || typeof redirectUri !== 'string' || typeof brand !== 'string' || !code || !redirectUri || !brand) {
    return json(400, { error: 'code, redirectUri and brand are required' });
  }
  const clients = (await loadClients()).file;
  const knownBrands = allBrands(plannedBrands(), clients);
  if (!knownBrands.has(brand)) return json(400, { error: `unknown client "${brand}"` });

  try {
    const key = parseKey(process.env['CHANNEL_KEY']);
    const app = { appId: requireEnv('FACEBOOK_APP_ID'), appSecret: requireEnv('FACEBOOK_APP_SECRET') };
    const userToken = await longLivedUserToken(app, await exchangeCode(app, redirectUri, code));
    const pages = await listPages(userToken);
    // Who logged in is best effort: a failure must not stop connecting posting, so it only skips the comparison.
    const login = await fetchIdentity(userToken).catch(() => null);
    if (pages.length === 0) return json(422, { error: 'No Pages were approved. Choose at least one Page you manage.' });

    const mode = isAccountMode(body?.['mode']) ? body['mode'] : 'any';
    if (login && mode !== 'any') {
      const accountCheck = checkPostingMode({ mode, loginId: login.id, ads: (await loadAds()).file.connections.find((c) => c.brand === brand) });
      if (!accountCheck.ok) return json(409, { code: accountCheck.code, error: accountCheck.error });
    }

    const { file, etag } = await loadChannels();
    const verdict = checkHolders(file, clients, brand, pages.map((p) => `facebook:${p.id}`), holderOptions(body));
    if (!verdict.ok) return accountInUse(verdict);
    await saveChannels(addFacebookPages(file, brand, pages, key, Date.now(), login?.id), etag);
    return json(200, { pages: pages.map((p) => ({ id: p.id, name: p.name })) });
  } catch (error) {
    console.error(describeError(error));
    if (error instanceof FacebookApiError) return json(502, { error: 'Facebook did not accept the approval. Try connecting again.' });
    return json(500, { error: 'could not save the connection' });
  }
}
