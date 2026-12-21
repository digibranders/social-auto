/**
 * Meta WhatsApp webhook endpoint.
 *
 * GET  /api/webhooks/whatsapp  Meta's check when the callback is saved: hub.verify_token must match WHATSAPP_WEBHOOK_VERIFY_TOKEN; the
 *                              answer is hub.challenge.
 * POST /api/webhooks/whatsapp  Incoming messages and delivery updates. The body is signed with the app secret (X-Hub-Signature-256).
 *
 * A valid post is answered 200 once the messages are kept. If keeping them fails the answer is 500, so Meta sends the post again
 * (it retries for up to 7 days); a repeated post changes nothing, because messages are kept once by id.
 */
import { timingSafeEqual } from 'node:crypto';
import { keepCampaignDeliveries } from '../_crm/campaign-deliveries.js';
import { verifyMetaSignature } from '../../lib/autodm.js';
import { describeError, json } from '../../lib/http.js';
import { inTurn } from '../../lib/in-turn.js';
import { EditError } from '../../lib/overrides.js';
import { loadWhatsApp, saveWhatsApp, storeConfigured } from '../../lib/store.js';
import { applyTemplateUpdates, onIncoming } from '../../lib/whatsapp-automation.js';
import { loadWhatsAppNumbers } from '../../lib/store.js';
import { notifyStatuses } from '../../lib/whatsapp-event-notify.js';
import { applyEvents, parseTemplateUpdates, parseWhatsAppWebhook, WHATSAPP_TURN, type IncomingMessage, type WhatsAppFile } from '../../lib/whatsapp.js';

const MAX_WEBHOOK_BYTES = 256 * 1024;
const SAVE_TRIES = 4;

function matchesVerifyToken(provided: string | null, expected: string | undefined): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const challenge = params.get('hub.challenge');
  if (params.get('hub.mode') === 'subscribe' && challenge !== null && matchesVerifyToken(params.get('hub.verify_token'), process.env['WHATSAPP_WEBHOOK_VERIFY_TOKEN'])) {
    return new Response(challenge, { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  return json(403, { error: 'verification failed' });
}

export async function POST(request: Request): Promise<Response> {
  const secrets = [process.env['WHATSAPP_APP_SECRET'], process.env['FACEBOOK_APP_SECRET']].filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
  if (secrets.length === 0) return json(503, { error: 'WHATSAPP_APP_SECRET is not set' });

  if (Number(request.headers.get('content-length') ?? 0) > MAX_WEBHOOK_BYTES) return json(413, { error: 'payload too large' });
  const rawBody = new Uint8Array(await request.arrayBuffer());
  if (rawBody.length > MAX_WEBHOOK_BYTES) return json(413, { error: 'payload too large' });

  const signature = request.headers.get('x-hub-signature-256');
  if (!secrets.some((secret) => verifyMetaSignature(rawBody, signature, secret))) return json(401, { error: 'invalid signature' });

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(rawBody).toString('utf8'));
  } catch {
    return json(400, { error: 'invalid json' });
  }

  const events = parseWhatsAppWebhook(payload, Date.now());
  const templateUpdates = parseTemplateUpdates(payload);
  if (templateUpdates.length > 0 && storeConfigured()) {
    // A template's review result: kept for the client that owns the business account. A failure is logged, not retried by Meta, because the "Check Meta's answers" button reads the same truth.
    await applyTemplateUpdates(templateUpdates, (await loadWhatsAppNumbers()).file).catch((error: unknown) => console.error(`whatsapp webhook: template update failed: ${describeError(error)}`));
  }
  if (events.messages.length === 0 && events.statuses.length === 0 && (events.synced?.length ?? 0) === 0 && (events.edits?.length ?? 0) === 0) return json(200, { ok: true, processed: 0 });
  if (!storeConfigured()) {
    console.error('whatsapp webhook: storage is not set up, so the post was not kept');
    return json(500, { error: 'storage is not set up' });
  }

  try {
    // Posts that arrive together are kept one after another in this process, so they do not start from the same version. The retry
    // below is for a save that still lost the race, such as one made by another process.
    let fresh: IncomingMessage[] = [];
    let kept: { before: WhatsAppFile; after: WhatsAppFile } | null = null;
    const answer = await inTurn(WHATSAPP_TURN, async () => {
      for (let attempt = 1; ; attempt++) {
        const { file, etag } = await loadWhatsApp();
        const known = new Set(file.messages.map((m) => m.id));
        const applied = applyEvents(file, events);
        if (applied.added === 0 && applied.updated === 0) return json(200, { ok: true, processed: 0, duplicate: true });
        try {
          await saveWhatsApp(applied.file, etag);
          fresh = events.messages.filter((m) => !known.has(m.id));
          kept = { before: file, after: applied.file };
          console.log(`whatsapp webhook: kept ${applied.added} message(s), updated ${applied.updated} status(es)`);
          return json(200, { ok: true, processed: applied.added + applied.updated });
        } catch (error) {
          if (error instanceof EditError && error.code === 'CONFLICT' && attempt < SAVE_TRIES) continue;
          throw error;
        }
      }
    });
    // After the answer is decided and outside the queue: automation is best effort and never changes what Meta is told.
    await onIncoming(fresh, Date.now()).catch((error: unknown) => console.error(`whatsapp webhook: automation failed: ${describeError(error)}`));
    await keepCampaignDeliveries(events.statuses).catch((error: unknown) => console.error(`whatsapp webhook: campaign delivery updates failed: ${describeError(error)}`));
    const changed = kept as { before: WhatsAppFile; after: WhatsAppFile } | null;
    // Not waited for: a business's slow server must not delay the answer to Meta.
    if (changed) void notifyStatuses(changed.before, changed.after, Date.now()).catch((error: unknown) => console.error(`whatsapp webhook: delivery events failed: ${describeError(error)}`));
    return answer;
  } catch (error) {
    console.error(`whatsapp webhook: could not keep the post: ${describeError(error)}`);
    return json(500, { error: 'could not keep the post' });
  }
}
