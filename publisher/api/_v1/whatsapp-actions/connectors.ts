/** What each connectors action of /api/v1/whatsapp may carry, and which of them can start a message. */
import type { DomainActions } from './types.js';

export const CONNECTORS: DomainActions = {
  fields: {
    addHttpAuth: ['label', 'headerName', 'headerValue'],
    renameConnection: ['id', 'label'],
    removeConnection: ['id'],
    googleSheetsConnectUrl: ['connectionId', 'returnUrl'],
    createSheet: ['connectionId', 'title', 'headers'],
  },
};
