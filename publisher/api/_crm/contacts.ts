/** Contacts, groups and custom fields: the actions of POST /api/whatsapp-crm that only change the document. */
import {
  addContact,
  addContactsToGroup,
  addCustomField,
  addGroup,
  deleteContact,
  deleteContacts,
  markContactsAgreed,
  deleteCustomField,
  deleteGroup,
  deleteTag,
  importContacts,
  noteExport,
  removeContactsFromGroup,
  renameGroup,
  renameTag,
  setContact,
  updateCustomField,
  updateGroup,
  uploadContacts,
  type ContactInput,
} from '../../lib/whatsapp-crm.js';
import type { Change } from './types.js';

const DETAILS = ['name', 'groups', 'optIn', 'firstName', 'lastName', 'email', 'company', 'industry', 'website', 'address', 'tags', 'custom', 'source'] as const;
const detailsOf = (body: Record<string, unknown>): Omit<ContactInput, 'phone'> => Object.fromEntries(DETAILS.map((key) => [key, body[key]]));

export const CONTACTS_ACTIONS: Record<string, Change> = {
  addContact: (crm, b, now) => ({ crm: addContact(crm, { ...detailsOf(b), phone: b['phone'], update: b['update'] }, now) }),
  importContacts: (crm, b, now) => {
    const done = importContacts(crm, b['text'], b['group'], b['optIn'], now);
    return { crm: done.crm, extra: { added: done.added, skipped: done.skipped } };
  },
  uploadContacts: (crm, b, now) => {
    const { crm: next, ...result } = uploadContacts(crm, b['csv'], b['group'], now);
    return { crm: next, extra: { ...result } };
  },
  noteExport: (crm, b, now) => ({ crm: noteExport(crm, b['count'], b['by'], now) }),
  setContact: (crm, b) => ({ crm: setContact(crm, b['id'], detailsOf(b)) }),
  deleteContact: (crm, b) => ({ crm: deleteContact(crm, b['id']) }),
  deleteContacts: (crm, b) => {
    const done = deleteContacts(crm, b['ids']);
    return { crm: done.crm, extra: { deleted: done.deleted } };
  },
  markContactsAgreed: (crm, b) => {
    const { crm: next, ...result } = markContactsAgreed(crm, b['ids']);
    return { crm: next, extra: result };
  },
  addGroup: (crm, b, now) => ({ crm: addGroup(crm, b['name'], { description: b['description'], tags: b['tags'] }, now) }),
  updateGroup: (crm, b) => ({ crm: updateGroup(crm, b['name'], { description: b['description'], tags: b['tags'] }) }),
  addContactsToGroup: (crm, b, now) => {
    const done = addContactsToGroup(crm, b['group'], b['phones'], { description: b['description'], tags: b['tags'] }, now);
    return { crm: done.crm, extra: { added: done.added, already: done.already, skipped: done.skipped } };
  },
  removeContactsFromGroup: (crm, b) => {
    const done = removeContactsFromGroup(crm, b['group'], b['phones']);
    return { crm: done.crm, extra: { removed: done.removed } };
  },
  deleteGroup: (crm, b) => ({ crm: deleteGroup(crm, b['name']) }),
  renameGroup: (crm, b) => ({ crm: renameGroup(crm, b['name'], b['newName']) }),
  renameTag: (crm, b) => ({ crm: renameTag(crm, b['tag'], b['newName']) }),
  deleteTag: (crm, b) => ({ crm: deleteTag(crm, b['tag']) }),
  addCustomField: (crm, b) => {
    const done = addCustomField(crm, b);
    return { crm: done.crm, extra: { id: done.field.id } };
  },
  updateCustomField: (crm, b) => ({ crm: updateCustomField(crm, b['id'], b) }),
  deleteCustomField: (crm, b) => ({ crm: deleteCustomField(crm, b['id']) }),
};
