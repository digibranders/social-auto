/**
 * GET /api/whatsapp-media?brand=x&id=<message id>  The file of one message of one client's conversations. Called only by the dashboard server
 * (EDIT_SECRET). The caller names a message, never a Meta media id, so a client can only ever reach files sent to its own number.
 */
import { describeError, isAuthorized, json } from '../lib/http.js';
import { loadWhatsApp, loadWhatsAppNumbers, storeConfigured } from '../lib/store.js';
import { fetchMedia, MediaGoneError, MediaTooBigError } from '../lib/whatsapp-media.js';
import { BRAND, brandConfig, scopeMessages } from '../lib/whatsapp-numbers.js';
import { isTokenError, TOKEN_EXPIRED_MESSAGE, type MediaRef } from '../lib/whatsapp.js';

/** Types a browser can show without running anything. Everything else is handed over as a download. */
const SHOWN: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr', 'video/mp4', 'video/3gpp']);

function fileResponse(media: MediaRef, bytes: Uint8Array): Response {
  const shown = SHOWN.has(media.mime);
  const name = encodeURIComponent(media.name ?? 'file').replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return new Response(new Uint8Array(bytes), {
    headers: {
      'Content-Type': shown ? media.mime : 'application/octet-stream',
      'Content-Disposition': shown ? 'inline' : `attachment; filename*=UTF-8''${name}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, no-store',
    },
  });
}

export async function GET(request: Request): Promise<Response> {
  if (!isAuthorized(request, process.env['EDIT_SECRET'])) return json(401, { error: 'unauthorized' });
  if (!storeConfigured()) return json(503, { error: 'storage is not set up' });
  const params = new URL(request.url).searchParams;
  const brand = params.get('brand') ?? '';
  if (!BRAND.test(brand)) return json(400, { error: 'Pick a client first.' });
  const [{ file }, { file: numbers }] = await Promise.all([loadWhatsApp(), loadWhatsAppNumbers()]);
  const media = scopeMessages(file, numbers, brand).messages.find((m) => m.id === params.get('id'))?.media;
  const config = brandConfig(numbers, brand);
  if (!media || !config) return json(404, { error: 'There is no file here.' });
  try {
    return fileResponse(media, await fetchMedia(config, media.id));
  } catch (error) {
    if (error instanceof MediaGoneError) return json(410, { error: 'This file is no longer available. WhatsApp keeps files for 7 days.' });
    if (error instanceof MediaTooBigError) return json(413, { error: 'This file is too big to show here.' });
    if (isTokenError(error)) return json(409, { error: TOKEN_EXPIRED_MESSAGE });
    console.error(`whatsapp media: ${brand}: ${describeError(error)}`);
    return json(502, { error: 'WhatsApp did not give the file.' });
  }
}
