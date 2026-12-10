/** Campaigns (sending one is in whatsapp-crm.ts): the actions of POST /api/whatsapp-crm that only change the document. */
import { createCampaign, deleteCampaign } from '../../lib/whatsapp-crm.js';
import type { Change } from './types.js';

export const CAMPAIGNS_ACTIONS: Record<string, Change> = {
  createCampaign: (crm, b, now) => {
    const made = createCampaign(crm, { name: b['name'], templateId: b['templateId'], group: b['group'], params: b['params'], scheduledAt: b['scheduledAt'], phones: b['phones'], optedInOnly: b['optedInOnly'], fallbacks: b['fallbacks'], description: b['description'], media: b['media'], offerEndsAt: b['offerEndsAt'] }, now);
    return { crm: made.crm, extra: { id: made.campaign.id } };
  },
  deleteCampaign: (crm, b) => ({ crm: deleteCampaign(crm, b['id']) }),
};
