/** What each staff action of /api/v1/whatsapp may carry. They are done in lib/whatsapp-staff-run.ts. */
import type { DomainActions } from './types.js';

export const STAFF: DomainActions = {
  fields: {
    addStaff: ['name', 'phone', 'team', 'agreed'],
    importStaff: ['text', 'agreed'],
    updateStaff: ['id', 'name', 'team', 'agreed'],
    removeStaff: ['id'],
    sendNotice: ['templateId', 'params', 'team'],
  },
  sends: ['sendNotice'],
};

export const isStaffAction = (action: string): boolean => Object.hasOwn(STAFF.fields, action);
