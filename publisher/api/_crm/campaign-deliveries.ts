/** Delivery updates from Meta, kept on the campaigns they belong to (the chat keeps only its newest messages). */
import { loadWhatsAppCrm, loadWhatsAppNumbers } from '../../lib/store.js';
import { recordDeliveries } from '../../lib/whatsapp-crm.js';
import { brandOfNumber } from '../../lib/whatsapp-numbers.js';
import type { StatusUpdate } from '../../lib/whatsapp.js';
import { changeCrm } from './change-crm.js';

export async function keepCampaignDeliveries(statuses: readonly StatusUpdate[]): Promise<void> {
  if (statuses.length === 0) return;
  const { file: numbers } = await loadWhatsAppNumbers();
  const brands = new Map<string, StatusUpdate[]>();
  for (const update of statuses) {
    const brand = brandOfNumber(numbers, update.phoneNumberId);
    if (brand) brands.set(brand, [...(brands.get(brand) ?? []), update]);
  }
  for (const [brand, updates] of brands) {
    // Looked at first, so a post about chat messages only does not rewrite the book.
    if (!recordDeliveries((await loadWhatsAppCrm(brand)).file, updates).changed) continue;
    await changeCrm(brand, (crm) => ({ crm: recordDeliveries(crm, updates).crm, extra: null }));
  }
}
