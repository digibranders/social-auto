/** What each sequences action of /api/v1/whatsapp may carry, and which of them can start a message. */
import type { DomainActions } from './types.js';

export const SEQUENCES: DomainActions = {
  fields: {
    createSequence: ['name', 'group', 'steps', 'description', 'trigger', 'phones', 'optedInOnly', 'stopOnReply', 'window', 'on', 'conditions', 'waitForDelivery'],
    updateSequence: ['id', 'name', 'steps', 'description', 'optedInOnly', 'stopOnReply', 'window', 'on', 'conditions', 'waitForDelivery'],
    removeFromSequence: ['id', 'phone'],
    setSequenceEnabled: ['id', 'enabled'],
    deleteSequence: ['id'],
    runSequences: [],
    setWhatsappSettings: ['optOutWords', 'timezone'],
  },
  sends: ['runSequences'],
  sendsWhenEnabled: ['setSequenceEnabled'],
};
