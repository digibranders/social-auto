/** What each online store action of /api/v1/whatsapp may carry. They are done in lib/whatsapp-store-run.ts. */
import type { DomainActions } from './types.js';

export const STORE: DomainActions = {
  fields: {
    setStore: ['kind', 'name', 'country', 'secret', 'completedMeans'],
    newStoreSecret: [],
    setStoreEvent: ['event', 'enabled', 'templateId', 'params'],
    removeStore: [],
  },
  sendsWhenEnabled: ['setStoreEvent'],
};

export const isStoreAction = (action: string): boolean => Object.hasOwn(STORE.fields, action);
