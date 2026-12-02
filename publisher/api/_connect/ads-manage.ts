/**
 * Changes to a client's paid-ads connection that need no new login. Called only by the dashboard's server (EDIT_SECRET).
 *
 * POST /api/ads-manage   {"brand": "...", "action": "choose", "adAccountId"?: "act_...", "pageId"?: "...", "whatsappConfirmed"?: true}
 * POST /api/ads-manage   {"brand": "...", "action": "disconnect"}
 *
 * "choose" only accepts ad accounts and Pages the person approved. "disconnect" deletes our saved login (the person
 * can also remove the app in Facebook's settings). Nothing here touches a campaign.
 */
import { adsFor, adsView, AdsChoiceError, chooseAdsAssets, removeAdsConnection } from '../../lib/ads.js';
import { describeError, isAuthorized, json } from '../../lib/http.js';
import { loadAds, saveAds, storeConfigured } from '../../lib/store.js';

const MAX_BODY_BYTES = 2 * 1024;

export async function POST(request: Request): Promise<Response> {
  if (!isAuthorized(request, process.env['EDIT_SECRET'])) return json(401, { error: 'unauthorized' });
  if (!storeConfigured()) return json(503, { error: 'storage is not set up' });
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return json(413, { error: 'request too large' });

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const brand = body?.['brand'];
  if (typeof brand !== 'string' || !brand) return json(400, { error: 'brand is required' });
  try {
    const { file, etag } = await loadAds();
    if (!adsFor(file, brand)) return json(404, { code: 'NO_ADS_CONNECTION', error: 'This client has no paid ads connection.' });
    if (body?.['action'] === 'disconnect') {
      await saveAds(removeAdsConnection(file, brand), etag);
      return json(200, { ok: true });
    }
    if (body?.['action'] === 'choose') {
      const { adAccountId, pageId, whatsappConfirmed } = body;
      if ((adAccountId !== undefined && typeof adAccountId !== 'string') || (pageId !== undefined && typeof pageId !== 'string') || (whatsappConfirmed !== undefined && typeof whatsappConfirmed !== 'boolean')) {
        return json(400, { error: 'adAccountId and pageId must be text, whatsappConfirmed true or false' });
      }
      const next = chooseAdsAssets(file, brand, {
        ...(adAccountId !== undefined ? { adAccountId } : {}),
        ...(pageId !== undefined ? { pageId } : {}),
        ...(whatsappConfirmed !== undefined ? { whatsappConfirmed } : {}),
      });
      await saveAds(next, etag);
      return json(200, { connection: adsView(adsFor(next, brand)!) });
    }
    return json(400, { error: 'action must be "choose" or "disconnect"' });
  } catch (error) {
    if (error instanceof AdsChoiceError) return json(422, { code: 'INVALID_CHOICE', error: error.message });
    console.error(describeError(error));
    return json(500, { error: 'could not save the change' });
  }
}
