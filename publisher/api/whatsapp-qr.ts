/**
 * The QR picture of a tracked link: scan it and the phone opens the link's address, which counts the visit and opens WhatsApp.
 *
 * GET /api/whatsapp-qr?b=<client>&l=<link id>[&format=png]     Public, like the link itself. SVG by default (sharp at any size, good for print); png for a picture file.
 *
 * It draws the address of the link, never the number or the message, so a printed code keeps working if the link is deleted or replaced
 * (the address then simply says the link is not active), and nothing private is in the picture.
 */
import QRCode from 'qrcode';
import { describeError } from '../lib/http.js';
import { loadWhatsAppCrm, storeConfigured } from '../lib/store.js';
import { BRAND } from '../lib/whatsapp-numbers.js';

const LINK_ID = /^[0-9a-f-]{36}$/;
const gone = (): Response => new Response('This link is not active.', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const brand = params.get('b') ?? '';
  const id = params.get('l') ?? '';
  if (!BRAND.test(brand) || !LINK_ID.test(id) || !storeConfigured()) return gone();
  if (!(await loadWhatsAppCrm(brand)).file.links.some((l) => l.id === id)) return gone();

  const origin = (process.env['PUBLIC_ORIGIN'] ?? new URL(request.url).origin).replace(/\/$/, '');
  const address = `${origin}/api/whatsapp-link?b=${encodeURIComponent(brand)}&l=${encodeURIComponent(id)}`;
  const options = { errorCorrectionLevel: 'M', margin: 2 } as const;
  try {
    if (params.get('format') === 'png') {
      const picture = await QRCode.toBuffer(address, { ...options, type: 'png', width: 1024 });
      return new Response(new Uint8Array(picture), { status: 200, headers: { 'Content-Type': 'image/png', 'Content-Disposition': 'inline; filename="whatsapp-qr.png"', 'Cache-Control': 'public, max-age=3600' } });
    }
    const svg = await QRCode.toString(address, { ...options, type: 'svg' });
    return new Response(svg, { status: 200, headers: { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
  } catch (error) {
    console.error(`whatsapp qr: ${describeError(error)}`);
    return new Response('The picture could not be made.', { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}
