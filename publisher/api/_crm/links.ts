/** Tracked links: the actions of POST /api/whatsapp-crm that only change the document. */
import { createLink, deleteLink } from '../../lib/whatsapp-crm.js';
import type { Change } from './types.js';

export const LINKS_ACTIONS: Record<string, Change> = {
  createLink: (crm, b, now) => {
    const made = createLink(crm, { name: b['name'], phone: b['phone'], code: b['code'], text: b['text'] }, now);
    return { crm: made.crm, extra: { id: made.link.id } };
  },
  deleteLink: (crm, b) => ({ crm: deleteLink(crm, b['id']) }),
};
