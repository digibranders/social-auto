/**
 * Product posts from a client's store, for signed-in people only. The review service reads the store and draws the pictures; this only passes requests on.
 *
 *   GET  /api/store?brand=<brand>                      the latest batch
 *   GET  /api/store?brand=<brand>&view=image&id=<n>    one post's picture
 *   POST /api/store  { "action": "make", "brand", "site" }     make posts from a store link
 *   POST /api/store  { "action": "check", "brand", "id" }      is the price and stock still the same?
 */
import { describeError, json } from '../lib/http.js';
import { isSameOrigin, isSignedIn } from '../lib/security.js';

const BRAND = /^[a-z0-9][a-z0-9-]{0,62}$/;
const POST_ID = /^[1-9][0-9]?$/;
/** Reading a store can take many page requests. */
const TIMEOUT_MS = 120_000;
const MAX_BODY_BYTES = 2 * 1024;

async function relay(path: string, init: RequestInit): Promise<Response> {
  const base = process.env['REVIEW_URL'];
  const secret = process.env['REVIEW_SECRET'];
  if (!base || !secret) return json(503, { error: 'The review service is not configured' });
  try {
    const response = await fetch(`${base.replace(/\/+$/, '')}${path}`, { ...init, headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.ok && response.headers.get('content-type') === 'image/png') {
      return new Response(await response.arrayBuffer(), { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' } });
    }
    const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.ok && answer) return json(200, answer);
    const message = answer?.['error'];
    const known = response.status >= 400 && response.status < 500 && typeof message === 'string';
    return json(known ? response.status : 502, { error: known ? message : `The review service answered ${response.status}` });
  } catch (error) {
    return json(502, { error: describeError(error) });
  }
}

export async function GET(request: Request): Promise<Response> {
  if (!isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) return json(401, { error: 'Not signed in' });
  const query = new URL(request.url).searchParams;
  const brand = query.get('brand') ?? '';
  const id = query.get('id') ?? '';
  const image = query.get('view') === 'image';
  if (!BRAND.test(brand) || (image && !POST_ID.test(id))) return json(400, { error: 'Invalid request' });
  return relay(`/review/store/${brand}${image ? `/${id}/image` : ''}`, { method: 'GET' });
}

export async function POST(request: Request): Promise<Response> {
  if (!isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) return json(401, { error: 'Not signed in' });
  if (!isSameOrigin(request)) return json(403, { error: 'Request not allowed' });
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return json(413, { error: 'That is too large' });
  const body = (await request.json().catch(() => null)) as { action?: unknown; brand?: unknown; site?: unknown; id?: unknown } | null;
  const { action, brand, site, id } = body ?? {};
  if (typeof brand !== 'string' || !BRAND.test(brand)) return json(400, { error: 'Invalid request' });
  if (action === 'make' && typeof site === 'string' && site.trim() !== '' && site.length <= 200) return relay(`/review/store/${brand}`, { method: 'POST', body: JSON.stringify({ site: site.trim() }) });
  if (action === 'check' && typeof id === 'string' && POST_ID.test(id)) return relay(`/review/store/${brand}/${id}/check`, { method: 'POST' });
  return json(400, { error: 'Invalid request' });
}
