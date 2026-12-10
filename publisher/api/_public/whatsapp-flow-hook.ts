/**
 * POST /api/public/v1/flows/hook?brand=<client>&flow=<id>   starts one visual flow for one contact. PUBLIC: anyone on the internet can
 * reach it, so it needs a security review before it is relied on.
 *
 *   Authorization: Bearer <the flow's token>   (never in the address, which servers log)
 *   {"phone": "919800000001", "variables": {"order_id": "ORD-1"}}
 *
 * Answers 404 for an unknown client or flow and for a wrong token alike, 429 over 60 calls a minute for a flow, and 409 when the person may
 * not be messaged. It never says whether a number is a contact beyond that.
 */
import { automationEnabled } from '../../lib/whatsapp-automation.js';
import { describeError, json } from '../../lib/http.js';
import { loadWhatsAppCrm, loadWhatsAppNumbers, storeConfigured } from '../../lib/store.js';
import { HOOK_MAX_BYTES, noteWrong, readHookBody, takeHookCall, tokenMatches, tooManyWrong } from '../../lib/whatsapp-flow-hook.js';
import { startForContact } from '../../lib/whatsapp-flows-run.js';
import { BRAND, brandConfig } from '../../lib/whatsapp-numbers.js';

const FLOW_ID = /^[A-Za-z0-9-]{1,80}$/;

export async function POST(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const brand = params.get('brand') ?? '';
  const flowId = params.get('flow') ?? '';
  if (!BRAND.test(brand) || !FLOW_ID.test(flowId)) return json(404, { error: 'not found' });
  const address = request.headers.get('x-real-ip') ?? 'unknown';
  if (tooManyWrong(address, Date.now())) return json(429, { error: 'Too many calls. Try again in a minute.' });
  if (!storeConfigured()) return json(503, { error: 'not available' });
  try {
    const token = /^Bearer (.{20,100})$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
    const flow = (await loadWhatsAppCrm(brand)).file.flowGraphs?.find((f) => f.id === flowId);
    if (!flow || flow.trigger?.type !== 'webhook' || !tokenMatches(token, flow.hookHash)) {
      noteWrong(address, Date.now());
      return json(404, { error: 'not found' });
    }
    if (!takeHookCall(`${brand}:${flowId}`, Date.now())) return json(429, { error: 'Too many calls. Try again in a minute.' });
    const text = await request.text();
    if (Buffer.byteLength(text) > HOOK_MAX_BYTES) return json(413, { error: 'request too large' });
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return json(400, { error: 'send JSON with a phone' });
    }
    const body = readHookBody(parsed);
    if (!body) return json(400, { error: 'Send {"phone": "<number with country code>"} and, optionally, up to 10 text "variables".' });
    const config = brandConfig((await loadWhatsAppNumbers()).file, brand);
    if (!config || !automationEnabled()) return json(503, { error: 'Sending is not available now.' });
    const refused = await startForContact(brand, config, flowId, body.phone, body.variables, Date.now());
    if (refused) return json(409, { error: 'The flow was not started for this person.' });
    return json(200, { ok: true });
  } catch (error) {
    console.error(`whatsapp flow hook: ${brand}: ${describeError(error)}`);
    return json(500, { error: 'That could not be done.' });
  }
}
