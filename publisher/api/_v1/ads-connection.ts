/**
 * Whether a customer's paid ads are connected, and to what. Called by a product's server with its own key; a product only reaches workspaces it created.
 *
 * GET /api/v1/ads-connection?externalId=...
 *   {"connected": true, "connection": {"adAccountId": "act_...", "adAccountName", "currency", "adAccountState", "pageId", "pageName", "facebookUser",
 *    "whatsappConfirmed", "source": "same-as-posting" | "different-account" | "ads-first", "connectedAt", "tokenExpiresAt", "adAccounts": [...], "pages": [...]},
 *    "posting": {"facebook": true}}
 *   or {"connected": false, "connection": null, "posting": {"facebook": false}}
 *
 * The saved login is never returned. `posting.facebook` says whether a Facebook Page is already connected for posting, so a screen can offer
 * "use the same Facebook account" or "a different account" when she connects ads.
 */
import { adsFor, adsView } from '../../lib/ads.js';
import { errorResponse } from '../../lib/api-error.js';
import { json } from '../../lib/http.js';
import { workspaceFor } from '../../lib/product-workspace.js';
import { loadAds, loadChannels } from '../../lib/store.js';

export async function GET(request: Request): Promise<Response> {
  const found = await workspaceFor(request, new URL(request.url).searchParams.get('externalId'));
  if (found instanceof Response) return found;
  try {
    const [{ file }, { file: channels }] = await Promise.all([loadAds(), loadChannels()]);
    const connection = adsFor(file, found.workspace.brand);
    const facebook = channels.channels.some((c) => c.platform === 'facebook' && c.brand === found.workspace.brand);
    return json(200, { connected: connection !== undefined, connection: connection ? adsView(connection) : null, posting: { facebook } });
  } catch (error) {
    return errorResponse(error, 'read the ads connection');
  }
}
