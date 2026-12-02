/**
 * Adds a picture to one ad of a campaign that has not been sent. Called only by the dashboard's server (EDIT_SECRET). The picture must be a square JPG
 * (the same rules as hand-made posts); it is kept in the private store and the ad points to it. Editing clears any approval.
 *
 * POST /api/ads-picture?brand=<client>&id=<campaign id>&ad=<ad id>      body: the JPG file
 */
import { CampaignError } from '../../lib/ads-campaign.js';
import { edit } from '../../lib/ads-service.js';
import { describeError, isAuthorized, json } from '../../lib/http.js';
import { EditError, MAX_IMAGE_BYTES, validateJpeg } from '../../lib/overrides.js';
import { deleteImage, saveImage, storeConfigured } from '../../lib/store.js';
import { randomBytes } from 'node:crypto';

const BRAND = /^[a-z0-9][a-z0-9-]{0,40}$/;
const ID = /^[A-Za-z0-9-]{3,40}$/;

export async function POST(request: Request): Promise<Response> {
  if (!isAuthorized(request, process.env['EDIT_SECRET'])) return json(401, { error: 'unauthorized' });
  if (!storeConfigured()) return json(503, { error: 'storage is not set up' });
  const params = new URL(request.url).searchParams;
  const brand = params.get('brand') ?? '';
  const id = params.get('id') ?? '';
  const ad = params.get('ad') ?? '';
  if (!BRAND.test(brand) || !ID.test(id) || !ID.test(ad)) return json(400, { code: 'INVALID_REQUEST', error: 'brand, id and ad are required' });
  if (Number(request.headers.get('content-length') ?? 0) > MAX_IMAGE_BYTES) return json(413, { error: 'picture is too large' });
  let key: string | null = null;
  try {
    const bytes = new Uint8Array(await request.arrayBuffer());
    validateJpeg(bytes);
    key = randomBytes(16).toString('hex');
    await saveImage(key, bytes);
    await edit(brand, id, { ads: [{ id: ad, imageKey: key }] }, Date.now());
    return json(200, { imageKey: key });
  } catch (error) {
    // The picture was never attached: do not leave it behind.
    if (key) await deleteImage(key).catch(() => undefined);
    if (error instanceof EditError) return json(error.status, { code: 'INVALID_REQUEST', error: error.message });
    if (error instanceof CampaignError) return json(error.status, { code: error.code, error: error.message });
    console.error(describeError(error));
    return json(500, { error: 'could not save the picture' });
  }
}
