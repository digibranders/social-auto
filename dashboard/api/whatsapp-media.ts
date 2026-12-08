/**
 * GET /api/whatsapp-media?brand=x&id=<message id>  The photo, voice note, video or document of one message, for the chat. Signed-in people
 * only. The publisher gets it from Meta; this passes it on, in parts when the browser's player asks for parts.
 */
import { describeError, json } from '../lib/http.js';
import { isSignedIn } from '../lib/security.js';

const TIMEOUT_MS = 40_000;
const CLIENT = /^[a-z0-9][a-z0-9-]{0,40}$/;
const MESSAGE_ID = /^[A-Za-z0-9._:=+/-]{1,200}$/;
const PASSED_ON = ['content-type', 'content-disposition', 'content-security-policy'] as const;

/** One "bytes=a-b" range, or null when there is none to honour; "bad" when it lies outside the file. */
function rangeOf(header: string | null, size: number): { start: number; end: number } | 'bad' | null {
  const found = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!found || (!found[1] && !found[2])) return null;
  const start = found[1] ? Number(found[1]) : Math.max(0, size - Number(found[2]));
  const end = found[1] && found[2] ? Math.min(Number(found[2]), size - 1) : size - 1;
  return start < size && start <= end ? { start, end } : 'bad';
}

export async function GET(request: Request): Promise<Response> {
  if (!isSignedIn(request, process.env['SESSION_SECRET'], Date.now())) return json(401, { error: 'Not signed in' });
  const params = new URL(request.url).searchParams;
  const brand = params.get('brand') ?? '';
  const id = params.get('id') ?? '';
  if (!CLIENT.test(brand) || brand === 'unassigned' || !MESSAGE_ID.test(id)) return json(400, { error: 'That file is not known.' });
  const target = process.env['EDIT_URL'];
  const secret = process.env['EDIT_SECRET'];
  if (!target || !secret) return json(503, { error: 'Editing is not configured' });
  const url = new URL('/api/whatsapp-media', target);
  url.searchParams.set('brand', brand);
  url.searchParams.set('id', id);
  try {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
      return json(response.status < 500 ? response.status : 502, { error: typeof body?.error === 'string' ? body.error : 'The file could not be fetched.' });
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const headers = new Headers({ 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=600' });
    for (const name of PASSED_ON) {
      const value = response.headers.get(name);
      if (value) headers.set(name, value);
    }
    const range = rangeOf(request.headers.get('range'), bytes.length);
    if (range === 'bad') return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${bytes.length}` } });
    if (!range) return new Response(bytes, { headers });
    headers.set('Content-Range', `bytes ${range.start}-${range.end}/${bytes.length}`);
    return new Response(bytes.slice(range.start, range.end + 1), { status: 206, headers });
  } catch (error) {
    return json(502, { error: describeError(error) });
  }
}
