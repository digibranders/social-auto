/**
 * Proxy for the file an Instagram Auto-DM rule sends (`/api/autodm-file` on the publisher): upload (PUT, the file's bytes as the body) and remove (DELETE).
 * Signed-in dashboard users only, from this site's own pages only. The public download address is the publisher's, not this one.
 */
import { describeError, json } from '../lib/http.js';
import { isSameOrigin, isSignedIn } from '../lib/security.js';

/** What the publisher takes (8 MB), with room for nothing else: the body is the file. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

async function forward(request: Request): Promise<Response> {
  if (!isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) return json(401, { error: 'Not signed in' });
  if (!isSameOrigin(request)) return json(403, { error: 'Request not allowed' });
  if (request.method !== 'PUT' && request.method !== 'DELETE') return json(405, { error: 'Method not allowed' });

  const target = process.env['EDIT_URL'];
  const secret = process.env['EDIT_SECRET'];
  if (!target || !secret) return json(503, { error: 'Editing is not configured' });

  const upstream = new URL('/api/autodm-file', target);
  upstream.search = new URL(request.url).search;

  let body: Uint8Array | undefined;
  if (request.method === 'PUT') {
    if (Number(request.headers.get('content-length') ?? 0) > MAX_FILE_BYTES) return json(413, { error: 'The file is larger than 8 MB' });
    body = new Uint8Array(await request.arrayBuffer());
    if (body.length > MAX_FILE_BYTES) return json(413, { error: 'The file is larger than 8 MB' });
    if (body.length === 0) return json(400, { error: 'No file was sent' });
  }

  try {
    const response = await fetch(upstream, {
      method: request.method,
      headers: { Authorization: `Bearer ${secret}`, ...(body ? { 'Content-Type': 'application/octet-stream' } : {}) },
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.ok) return json(200, answer ?? { ok: true });
    const message = answer?.['error'];
    const known = response.status >= 400 && response.status < 500 && typeof message === 'string';
    return json(known ? response.status : 502, { error: known ? message : `The publisher answered ${response.status}` });
  } catch (error) {
    return json(502, { error: describeError(error) });
  }
}

export const PUT = forward;
export const DELETE = forward;
