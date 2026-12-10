/** The one way the customer book is changed on the server, shared by the action files and the callers. */
import { inTurn } from '../../lib/in-turn.js';
import { EditError } from '../../lib/overrides.js';
import { loadWhatsAppCrm, saveWhatsAppCrm } from '../../lib/store.js';
import type { CrmFile } from '../../lib/whatsapp-crm.js';

const CRM_TURN = 'whatsapp:crm';

/** Reads, changes and saves the document, waiting for its turn and retrying against a save made at the same moment. */
export async function changeCrm<T>(brand: string, change: (crm: CrmFile) => { crm: CrmFile; extra: T }): Promise<T> {
  return inTurn(`${CRM_TURN}:${brand}`, async () => {
    for (let attempt = 1; ; attempt++) {
      const { file, etag } = await loadWhatsAppCrm(brand);
      const changed = change(file);
      try {
        await saveWhatsAppCrm(brand, changed.crm, etag);
        return changed.extra;
      } catch (error) {
        if (error instanceof EditError && error.code === 'CONFLICT' && attempt < 4) continue;
        throw error;
      }
    }
  });
}
