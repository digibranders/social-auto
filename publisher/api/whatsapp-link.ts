/**
 * The address on a QR code or in an ad: counts the visit, then opens WhatsApp with a message already written that carries the campaign code.
 *
 * GET /api/whatsapp-link?b=<client>&l=<link id>     Public. Answers 302 to https://wa.me/<number>?text=...ref:CODE
 *
 * The only thing it can do is count one view and redirect to the number saved with the link, so it needs no secret. A visit that cannot be
 * counted still redirects: the customer is never kept waiting for our bookkeeping.
 */
import { describeError } from '../lib/http.js';
import { loadWhatsAppCrm, storeConfigured } from '../lib/store.js';
import { countView, linkTarget } from '../lib/whatsapp-crm.js';
import { BRAND } from '../lib/whatsapp-numbers.js';
import { changeCrm } from './whatsapp-crm.js';

const LINK_ID = /^[0-9a-f-]{36}$/;
const gone = (): Response => new Response('This link is not active.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const brand = params.get('b') ?? '';
  const id = params.get('l') ?? '';
  if (!BRAND.test(brand) || !LINK_ID.test(id) || !storeConfigured()) return gone();
  const link = (await loadWhatsAppCrm(brand)).file.links.find((l) => l.id === id);
  if (!link) return gone();
  if (request.method !== 'HEAD') {
    await changeCrm(brand, (crm) => ({ crm: countView(crm, id), extra: null })).catch((error: unknown) => console.error(`whatsapp link: could not count a view: ${describeError(error)}`));
  }
  return new Response(null, { status: 302, headers: { Location: linkTarget(link), 'Cache-Control': 'no-store' } });
}
