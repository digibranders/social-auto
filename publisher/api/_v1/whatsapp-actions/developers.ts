/** What each API-key action of /api/v1/whatsapp may carry; they are done by lib/whatsapp-developers.ts, not forwarded to the dashboard's code. */
import type { DomainActions } from './types.js';

export const DEVELOPERS: DomainActions = {
  fields: {
    createApiKey: ['name'],
    revokeApiKey: ['id'],
  },
};
