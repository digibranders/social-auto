/**
 * The files of media templates. A "sample" goes to Meta's app upload and gives the handle a template is reviewed with; a "send" file goes to
 * the business number and gives the media id a message is sent with (Meta keeps it for 30 days). A copy is kept
 * (lib/whatsapp-files.ts) so the screens can show it and it can be uploaded again later.
 */
import { describeError } from '../../lib/http.js';
import { loadWhatsAppNumbers } from '../../lib/store.js';
import { CrmError } from '../../lib/whatsapp-crm.js';
import { brandConfig } from '../../lib/whatsapp-numbers.js';
import { keepTemplateFile, maxBytesFor, TEMPLATE_FILE_TYPES, tooBigWords } from '../../lib/whatsapp-files.js';
import { isTokenError, TOKEN_EXPIRED_MESSAGE, uploadMedia, uploadSample } from '../../lib/whatsapp.js';

/** The Meta app that samples are uploaded to; null when the server has none, and then no media template can be made. */
export const sampleAppId = (env: NodeJS.ProcessEnv = process.env): string | null => {
  const id = env['FACEBOOK_APP_ID']?.trim() ?? '';
  return /^\d+$/.test(id) ? id : null;
};

export type TemplateFileUse = 'sample' | 'send';

export async function uploadTemplateFile(brand: string, use: TemplateFileUse, file: File): Promise<({ handle: string } | { mediaId: string }) & { fileId?: string }> {
  if (!Object.hasOwn(TEMPLATE_FILE_TYPES, file.type)) throw new CrmError('Use a JPG or PNG picture, an MP4 video or a PDF.');
  if (file.size === 0) throw new CrmError('That file is empty.');
  if (file.size > maxBytesFor(file.type)) throw new CrmError(tooBigWords(file.type), 413);
  const { file: numbers } = await loadWhatsAppNumbers();
  const config = brandConfig(numbers, brand);
  if (!config) throw new CrmError('This client has no WhatsApp number that can send yet. Add it under Settings.', 503);
  const appId = sampleAppId();
  if (use === 'sample' && !appId) throw new CrmError('Templates with files are not set up on this server yet.', 503);
  const name = file.name.slice(0, 200) || 'file';
  let given: { handle: string } | { mediaId: string };
  try {
    given = use === 'sample' && appId ? { handle: await uploadSample(config, appId, file, name) } : { mediaId: await uploadMedia(config, file, name) };
  } catch (error) {
    if (isTokenError(error)) throw new CrmError(TOKEN_EXPIRED_MESSAGE, 409);
    console.error(`whatsapp: upload a template file of ${brand}: ${describeError(error)}`);
    throw new CrmError('WhatsApp did not accept the file. Try again, or try a smaller or different file.', 502);
  }
  // The copy is extra: Meta has the file already, so a failure to keep it (other than a full store) does not fail the upload.
  const kept = await keepTemplateFile(brand, file, Date.now(), 'mediaId' in given ? { mediaId: given.mediaId, phoneNumberId: config.phoneNumberId } : undefined).catch((error: unknown) => {
    if (error instanceof CrmError) throw error;
    console.error(`whatsapp: keep a template file of ${brand}: ${describeError(error)}`);
    return null;
  });
  return { ...given, ...(kept ? { fileId: kept.id } : {}) };
}
