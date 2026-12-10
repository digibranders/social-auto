/** What each contacts action of /api/v1/whatsapp may carry, and which of them can start a message. */
import type { DomainActions } from './types.js';

const DETAILS = ['name', 'groups', 'optIn', 'firstName', 'lastName', 'email', 'company', 'industry', 'website', 'address', 'tags', 'custom', 'source'] as const;

export const CONTACTS: DomainActions = {
  fields: {
    addContact: ['phone', 'update', ...DETAILS],
    importContacts: ['text', 'group', 'optIn'],
    uploadContacts: ['csv', 'group'],
    setContact: ['id', ...DETAILS],
    deleteContact: ['id'],
    changeContactPhone: ['id', 'phone'],
    blockContact: ['phone'],
    unblockContact: ['phone'],
    noteExport: ['count'],
    deleteContacts: ['ids'],
    markContactsAgreed: ['ids'],
    addGroup: ['name', 'description', 'tags'],
    updateGroup: ['name', 'description', 'tags'],
    addContactsToGroup: ['group', 'phones', 'description', 'tags'],
    removeContactsFromGroup: ['group', 'phones'],
    deleteGroup: ['name'],
    renameGroup: ['name', 'newName'],
    renameTag: ['tag', 'newName'],
    deleteTag: ['tag'],
    addCustomField: ['name', 'type', 'options', 'required'],
    updateCustomField: ['id', 'name', 'options', 'required'],
    deleteCustomField: ['id'],
  },
};
