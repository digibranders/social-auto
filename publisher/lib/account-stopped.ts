/** Why nothing may be sent for a client by itself right now, in words for the customer, or null when it may. For what the server sends without a person asking. */
import { billingEnded } from './pauses.js';
import { loadClients, loadPauses } from './store.js';

export async function whyStopped(brand: string): Promise<string | null> {
  if (process.env['SOCIAL_PUBLISHING_ENABLED'] !== 'true') return 'Sending is switched off for now.';
  const [{ file: clients }, { file: pauses }] = await Promise.all([loadClients(), loadPauses()]);
  return clients.clients.find((c) => c.brand === brand)?.archived || billingEnded(pauses, brand) ? 'Sending is stopped for this account.' : null;
}
