/**
 * POST /api/ads-campaigns   {"action": "create" | "edit" | "approve" | "send" | "pause" | "resume" | "delete" | "suggestion" | "autopilot" | "cap" | "pauseAll", ...}
 * POST /api/ads-picture?brand=&id=&ad=    body: the JPG
 * What staff do with a client's paid-ads campaigns. Signed-in people only, from this site's own pages only; the publisher checks every rule and
 * talks to Meta, through a secret the browser never sees.
 */
import { describeError, json } from '../../lib/http.js';
import { PUBLISHING_OFF_MESSAGE, publishingEnabled } from '../../lib/publishing.js';
import { isSameOrigin, isSignedIn } from '../../lib/security.js';

const JSON_LIMIT = 16 * 1024;
const PICTURE_LIMIT = 4 * 1024 * 1024;
const TIMEOUT_MS = 55_000;
const ACTIONS = ['create', 'edit', 'approve', 'send', 'pause', 'resume', 'startOver', 'delete', 'suggestion', 'autopilot', 'cap', 'pauseAll'];

async function relay(request: Request, path: string, query: string, contentType: string, limit: number): Promise<Response> {
  if (!isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) return json(401, { error: 'Not signed in' });
  if (!isSameOrigin(request)) return json(403, { error: 'Request not allowed' });
  const target = process.env['EDIT_URL'];
  const secret = process.env['EDIT_SECRET'];
  if (!target || !secret) return json(503, { error: 'Editing is not configured' });
  if (Number(request.headers.get('content-length') ?? 0) > limit) return json(413, { error: 'That is too large' });
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > limit) return json(413, { error: 'That is too large' });
  // Anything that can start or change spending is behind the publishing switch; only the actions that stop spending always work.
  let action: unknown = null;
  if (contentType === 'application/json') {
    try {
      action = (JSON.parse(new TextDecoder().decode(body)) as { action?: unknown } | null)?.action;
    } catch {
      return json(400, { error: 'The request is not valid' });
    }
  }
  if (action !== 'pause' && action !== 'pauseAll' && !publishingEnabled()) return json(503, { error: PUBLISHING_OFF_MESSAGE });
  try {
    const response = await fetch(new URL(`${path}${query}`, target), { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': contentType }, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.ok && answer) return json(200, answer);
    // Pass the publisher's explanation on (it is written for people), but never its raw failures.
    const message = answer?.['error'];
    const code = typeof answer?.['code'] === 'string' ? answer['code'] : null;
    const known = response.status >= 400 && typeof message === 'string' && (response.status < 500 || code !== null);
    // A failure with a code is one the publisher chose to report (Meta refused something): it is passed on with the status 424, because an
    // answer in the 5xx range has its body replaced by the proxy's own error page, and the reason would be lost.
    return json(known ? (response.status < 500 ? response.status : 424) : 502, known ? { error: message, ...(code ? { code } : {}) } : { error: `The publisher answered ${response.status}` });
  } catch (error) {
    return json(502, { error: describeError(error) });
  }
}

export async function POST(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname.endsWith('ads-picture') || url.searchParams.get('step') === 'ads-picture') {
    const keep = new URLSearchParams();
    for (const k of ['brand', 'id', 'ad']) keep.set(k, url.searchParams.get(k) ?? '');
    return relay(request, '/api/ads-picture', `?${keep}`, 'image/jpeg', PICTURE_LIMIT);
  }
  return relay(request, '/api/ads-campaigns', '', 'application/json', JSON_LIMIT);
}

export { ACTIONS };
