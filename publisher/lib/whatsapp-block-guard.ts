/** The last check before a message leaves: nothing is sent to a number the business has blocked, whichever part of the service asks. */

import { CrmError } from './whatsapp-crm-base.js';

export const BLOCKED_MESSAGE = 'This number is blocked, so nothing was sent.';

export async function refuseBlocked(phoneNumberId: string, requestBody: unknown): Promise<void> {
  // Imported here: the store reads WhatsApp's own file shapes, so a static import would go in a circle.
  const { loadWhatsAppCrm, loadWhatsAppNumbers, storeConfigured } = await import('./store.js');
  if (!storeConfigured() || typeof requestBody !== 'string') return;
  const { to } = JSON.parse(requestBody) as { to?: unknown };
  if (typeof to !== 'string') return;
  const { file: numbers } = await loadWhatsAppNumbers();
  const brand = numbers.numbers.find((n) => n.phoneNumberId === phoneNumberId)?.brand;
  if (brand === undefined) return;
  const { file } = await loadWhatsAppCrm(brand);
  if (Object.hasOwn(file.blocked ?? {}, to)) throw new CrmError(BLOCKED_MESSAGE, 409);
}
