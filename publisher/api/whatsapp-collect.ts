/**
 * The regular send of due WhatsApp sequence steps (lib/whatsapp-automation.ts). Sends nothing unless SOCIAL_PUBLISHING_ENABLED=true.
 *
 * GET /api/whatsapp-collect   (Authorization: Bearer $CRON_SECRET, from the server timer)
 */
import { describeError, isAuthorized, json } from '../lib/http.js';
import { storeConfigured } from '../lib/store.js';
import { automationEnabled, runAllSequences } from '../lib/whatsapp-automation.js';

export async function GET(request: Request): Promise<Response> {
  if (!isAuthorized(request, process.env['CRON_SECRET'])) return json(401, { error: 'unauthorized' });
  if (!automationEnabled()) return json(200, { skipped: 'WhatsApp automation is switched off (publishing is off, or WHATSAPP_AUTOMATION=false)' });
  if (!storeConfigured()) return json(503, { error: 'storage is not set up' });
  try {
    return json(200, { clients: await runAllSequences(Date.now()) });
  } catch (error) {
    console.error(describeError(error));
    return json(500, { error: 'the WhatsApp run failed' });
  }
}
