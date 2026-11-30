/**
 * The numbers the networks give for a customer's accounts and posts, kept by the daily check.
 *
 * GET /api/v1/analytics?externalId=<workspace>&from=YYYY-MM-DD&to=YYYY-MM-DD   (default: the last 30 days)
 *   {"posts": [{"postId", "channel", "platform", "permalink", "postedAt", "caption", "total", "series": [{"date", ...}]}],
 *    "accounts": [{"channel", "platform", "label", "series": [{"date", ...}], "audience"?, "searchTerms"?, "needs"?, "checkedAt"}],
 *    "hashtags": [{"tag", "posts", "avgReach"}], "checkedAt"}
 *
 * A number a network does not give is absent, never 0. `needs` on an account says why numbers are missing: "reconnect" (connect the account again to give the
 * new permission) or "followers" (too few followers for the audience). Read only, for this product's own workspaces.
 */
import { apiError, errorResponse } from '../../lib/api-error.js';
import { parseRange, viewFor } from '../../lib/analytics.js';
import { json } from '../../lib/http.js';
import { workspaceFor } from '../../lib/product-workspace.js';
import { connectedFor } from '../../lib/analytics-channels.js';
import { loadAnalytics } from '../../lib/store.js';
import { runAnalyticsCheck } from '../../lib/analytics-service.js';
import { analyticsEnabled } from '../analytics-collect.js';
import { REFRESH_GAP_MS } from '../analytics-refresh.js';

/** The workspaces being read right now, so a page opened twice (or a few people looking) starts one read, not several. */
const reading = new Set<string>();

/**
 * Starts reading a workspace's numbers from the networks without making the caller wait for them (a read takes a few seconds per account): used when its accounts
 * have never been read, so the first numbers appear within a minute of looking, not at the next scheduled check. Returns whether a read was started.
 */
export function readInBackground(brand: string, run: typeof runAnalyticsCheck = runAnalyticsCheck): boolean {
  if (reading.has(brand)) return false;
  reading.add(brand);
  void run(Date.now(), { brand, minRereadMs: REFRESH_GAP_MS })
    .catch((error: unknown) => console.error(`analytics read for ${brand} failed: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => reading.delete(brand));
  return true;
}

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const caller = await workspaceFor(request, params.get('externalId'));
  if (caller instanceof Response) return caller;
  if (!analyticsEnabled()) return apiError(503, 'SERVICE_NOT_CONFIGURED', 'analytics is not switched on yet');
  const range = parseRange(params.get('from'), params.get('to'), Date.now());
  if (typeof range === 'string') return apiError(400, 'INVALID_REQUEST', range);
  try {
    const { file } = await loadAnalytics();
    const view = viewFor(file, caller.workspace.brand, range.from, range.to, await connectedFor(caller.workspace.brand));
    if (view.channels.some((channel) => channel.status === 'waiting')) readInBackground(caller.workspace.brand);
    return json(200, { ...view });
  } catch (error) {
    return errorResponse(error, 'read the analytics');
  }
}
