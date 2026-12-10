/** What each templates action of /api/v1/whatsapp may carry, and which of them can start a message. */
import type { DomainActions } from './types.js';

const CONTENT = ['category', 'parameterFormat', 'header', 'headerExample', 'body', 'examples', 'footer', 'buttons', 'ctas', 'ttlSeconds', 'headerFormat', 'headerHandle', 'headerFileId', 'auth', 'offer', 'cards', 'cardFormat'];

export const TEMPLATES: DomainActions = {
  fields: {
    createTemplate: ['name', 'language', ...CONTENT],
    updateTemplate: ['id', ...CONTENT],
    editTemplate: ['id', ...CONTENT],
    // The file itself travels beside these in a multipart form.
    uploadTemplateSample: [],
    uploadTemplateMedia: [],
    deleteTemplate: ['id'],
    submitTemplate: ['id'],
    syncTemplates: [],
    browseLibrary: ['search', 'language'],
    createFromLibrary: ['name', 'language', 'libraryName', 'buttons'],
  },
};
