/**
 * Saves the paid-ads connection a person approved for a client: their ad account and Page, read with their Facebook
 * login. Called only by the dashboard's server (EDIT_SECRET), which passes on the one-time code Facebook gave after the
 * approval. The login is encrypted before it is stored and is never returned. Nothing here creates a campaign or spends money.
 *
 * POST /api/ads-connect   {"code": "...", "redirectUri": "...", "brand": "brandbasket", "mode": "same" | "different" | "any"}
 *
 * `mode` compares this login with the Facebook login used for posting: "same" must match it, "different" must not.
 * Refused with 409 WRONG_ACCOUNT / SAME_ACCOUNT when it does not hold, 409 ACCOUNT_IN_USE when another client already uses
 * the ad account, and 422 NO_AD_ACCOUNT / NO_PAGE when the person approved none.
 */
import {
  adAccountHolder,
  adsFor,
  adsView,
  AdsApiError,
  checkAccountMode,
  defaultAdAccount,
  defaultPage,
  fetchIdentity,
  isAccountMode,
  listAdAccounts,
  listAdsPages,
  postingFacebook,
  saveAdsConnection,
} from '../../lib/ads.js';
import { allBrands } from '../../lib/clients.js';
import { parseKey } from '../../lib/crypto.js';
import { exchangeCode, longLivedUserToken } from '../../lib/facebook.js';
import { describeError, isAuthorized, json, requireEnv } from '../../lib/http.js';
import { parseSchedule } from '../../lib/schedule.js';
import { scheduleData } from '../../lib/schedule-source.js';
import { loadAds, loadChannels, loadClients, saveAds, storeConfigured } from '../../lib/store.js';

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
  const mode = body?.['mode'] === undefined ? 'any' : body['mode'];
  if (!isAccountMode(mode)) return json(400, { error: 'mode must be "same", "different" or "any"' });
  const clients = (await loadClients()).file;
  if (!allBrands(parseSchedule(scheduleData).map((p) => p.brand ?? 'default'), clients).has(brand)) return json(400, { error: `unknown client "${brand}"` });

  try {
    const key = parseKey(process.env['CHANNEL_KEY']);
    const app = { appId: requireEnv('FACEBOOK_APP_ID'), appSecret: requireEnv('FACEBOOK_APP_SECRET') };
    const userToken = await longLivedUserToken(app, await exchangeCode(app, redirectUri, code));
    const [login, adAccounts, pages] = await Promise.all([fetchIdentity(userToken), listAdAccounts(userToken), listAdsPages(userToken)]);
    if (adAccounts.length === 0) return json(422, { code: 'NO_AD_ACCOUNT', error: 'No ad account was approved. Choose at least one ad account you manage.' });
    if (pages.length === 0) return json(422, { code: 'NO_PAGE', error: 'No Page was approved. Choose at least one Page you manage.' });

    const [{ file: channels }, { file, etag }] = await Promise.all([loadChannels(), loadAds()]);
    const posting = postingFacebook(channels, brand);
    const verdict = checkAccountMode({ mode, login, pages, posting });
    if (!verdict.ok) return json(409, { code: verdict.code, error: verdict.error });

    const before = adsFor(file, brand);
    const adAccount = adAccounts.find((a) => a.id === before?.adAccountId) ?? defaultAdAccount(adAccounts);
    const page = pages.find((p) => p.id === before?.pageId) ?? defaultPage(pages, posting.map((c) => c.pageId));
    if (!adAccount || !page) return json(422, { code: 'NO_AD_ACCOUNT', error: 'No usable ad account or Page was approved.' });
    if (adAccountHolder(file, adAccount.id, brand)) return json(409, { code: 'ACCOUNT_IN_USE', error: 'This ad account is already connected to another client.' });

    const next = saveAdsConnection(file, { brand, login, userToken, adAccounts, pages, adAccountId: adAccount.id, pageId: page.id, source: verdict.source }, key, Date.now());
    await saveAds(next, etag);
    return json(200, { connection: adsView(adsFor(next, brand)!) });
  } catch (error) {
    console.error(describeError(error));
    if (error instanceof AdsApiError) return json(502, { error: 'Facebook did not accept the approval. Try connecting again.' });
    return json(500, { error: 'could not save the connection' });
  }
}
