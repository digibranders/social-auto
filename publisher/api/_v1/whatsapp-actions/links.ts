/** What each links action of /api/v1/whatsapp may carry, and which of them can start a message. */
import type { DomainActions } from './types.js';

export const LINKS: DomainActions = {
  fields: {
    createLink: ['name', 'phone', 'code', 'text'],
    deleteLink: ['id'],
  },
};
