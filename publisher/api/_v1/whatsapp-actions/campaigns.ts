/** What each campaigns action of /api/v1/whatsapp may carry, and which of them can start a message. */
import type { DomainActions } from './types.js';

export const CAMPAIGNS: DomainActions = {
  fields: {
    createCampaign: ['name', 'templateId', 'group', 'params', 'scheduledAt', 'phones', 'optedInOnly', 'fallbacks', 'description', 'media', 'offerEndsAt'],
    deleteCampaign: ['id'],
    sendCampaign: ['id'],
  },
  sends: ['sendCampaign'],
};
