/** Sequences (running them is in whatsapp-crm.ts): the actions of POST /api/whatsapp-crm that only change the document. */
import { createSequence, deleteSequence, enrollNew, removeFromSequence, setSequenceEnabled, setWorkspaceSettings, updateSequence, type SequenceInput } from '../../lib/whatsapp-crm.js';
import type { Change } from './types.js';

const FIELDS = ['name', 'group', 'steps', 'description', 'trigger', 'phones', 'optedInOnly', 'stopOnReply', 'window', 'on', 'conditions', 'waitForDelivery'] as const;
const inputOf = (b: Record<string, unknown>): SequenceInput => Object.fromEntries(FIELDS.map((key) => [key, b[key]])) as unknown as SequenceInput;

export const SEQUENCES_ACTIONS: Record<string, Change> = {
  createSequence: (crm, b, now) => {
    const made = createSequence(crm, inputOf(b), now);
    return { crm: made.crm, extra: { id: made.sequence.id } };
  },
  setSequenceEnabled: (crm, b, now) => ({ crm: b['enabled'] === true ? enrollNew(setSequenceEnabled(crm, b['id'], true, now), now) : setSequenceEnabled(crm, b['id'], false) }),
  updateSequence: (crm, b) => ({ crm: updateSequence(crm, b['id'], inputOf(b)) }),
  removeFromSequence: (crm, b) => ({ crm: removeFromSequence(crm, b['id'], b['phone']) }),
  deleteSequence: (crm, b) => ({ crm: deleteSequence(crm, b['id']) }),
  setWhatsappSettings: (crm, b) => ({ crm: setWorkspaceSettings(crm, { optOutWords: b['optOutWords'], timezone: b['timezone'] }) }),
};
