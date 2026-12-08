/**
 * Gets the file behind a photo, voice note, video or document someone sent. Meta keeps it for 7 days: the media id answers with a short-lived
 * address, and that address gives the file to whoever shows the access token. Nothing is stored here; each look asks Meta again.
 */
import { WhatsAppApiError, whatsappGraph, type WhatsAppConfig } from './whatsapp.js';

export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
/** The hosts Meta serves media from. The token goes nowhere else. */
const MEDIA_HOSTS = ['fbsbx.com', 'facebook.com', 'fbcdn.net', 'whatsapp.net'];

export class MediaGoneError extends Error {}
export class MediaTooBigError extends Error {}

function isMetaAddress(url: URL): boolean {
  // The local stand-in for Meta serves its files from its own address.
  const standIn = process.env['WHATSAPP_GRAPH_URL'];
  if (standIn && url.origin === new URL(standIn).origin) return true;
  return url.protocol === 'https:' && MEDIA_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
}

/** Reads a body, giving up as soon as it passes the limit, so a wrong size claim cannot fill the memory. */
async function readLimited(response: Response): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  for (let chunk = await reader?.read(); chunk && !chunk.done; chunk = await reader?.read()) {
    size += chunk.value.length;
    if (size > MAX_MEDIA_BYTES) {
      await reader?.cancel();
      throw new MediaTooBigError();
    }
    parts.push(chunk.value);
  }
  return Buffer.concat(parts);
}

export async function fetchMedia(config: WhatsAppConfig, mediaId: string): Promise<Uint8Array> {
  const headers = { Authorization: `Bearer ${config.token}` };
  const found = await fetch(`${whatsappGraph()}/${mediaId}`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const info = (await found.json().catch(() => ({}))) as Record<string, unknown>;
  if (!found.ok || info['error']) {
    const detail = JSON.stringify(info['error'] ?? info).split(config.token).join('[token]');
    // 190 is an expired token; anything else Meta refuses about a media id means it no longer has the file.
    if (/"code"\s*:\s*190\b/.test(detail)) throw new WhatsAppApiError('read media', detail);
    if (found.status >= 400 && found.status < 500) throw new MediaGoneError();
    throw new WhatsAppApiError('read media', detail);
  }
  if (typeof info['file_size'] === 'number' && info['file_size'] > MAX_MEDIA_BYTES) throw new MediaTooBigError();
  const address = typeof info['url'] === 'string' && URL.canParse(info['url']) ? new URL(info['url']) : null;
  if (!address || !isMetaAddress(address)) throw new WhatsAppApiError('read media', 'Meta did not give a usable address');
  const file = await fetch(address, { headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (file.status === 404) throw new MediaGoneError();
  if (!file.ok) throw new WhatsAppApiError('download media', `status ${file.status}`);
  return readLimited(file);
}
