/**
 * The regular check of live paid-ads campaigns (see lib/ads-service.ts runAdsCheck): reads Meta's statuses and numbers, updates each campaign, sends
 * the alerts that are due, and (only for campaigns set to autopilot "smart") pauses clearly losing ads. It never switches anything on and never raises a budget.
 *
 * GET /api/ads-collect   (Authorization: Bearer $CRON_SECRET, from the server timer)
 */
import { runAdsCheck } from '../lib/ads-service.js';
import { describeError, isAuthorized, json } from '../lib/http.js';
import { notify } from '../lib/notify.js';
import { storeConfigured } from '../lib/store.js';

export async function GET(request: Request): Promise<Response> {
  if (!isAuthorized(request, process.env['CRON_SECRET'])) return json(401, { error: 'unauthorized' });
  if (!storeConfigured()) return json(503, { error: 'storage is not set up' });
  try {
    const report = await runAdsCheck(Date.now(), (alert) => notify({ title: alert.title, message: alert.message, priority: alert.priority, tags: alert.priority === 'high' ? 'rotating_light' : 'warning' }));
    return json(200, { ...report });
  } catch (error) {
    console.error(describeError(error));
    return json(500, { error: 'the paid ads check failed' });
  }
}
