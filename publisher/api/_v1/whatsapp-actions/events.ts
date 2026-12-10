/** What each events action of /api/v1/whatsapp may carry, and which of them can start a message. */
import type { DomainActions } from './types.js';

export const EVENTS: DomainActions = {
  fields: {
    setEvents: ['url'],
    clearEvents: [],
  },
};
