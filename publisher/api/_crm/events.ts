/** Events to another system (setting the address is in whatsapp-crm.ts): the actions of POST /api/whatsapp-crm that only change the document. */
import type { Change } from './types.js';

export const EVENTS_ACTIONS: Record<string, Change> = {
  clearEvents: (crm) => {
    const { events: _gone, ...rest } = crm;
    return { crm: rest };
  },
};
