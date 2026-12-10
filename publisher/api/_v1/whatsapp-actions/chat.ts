/** What each chat action of /api/v1/whatsapp may carry, and which of them can start a message. */
import type { DomainActions } from './types.js';

/** Actions about one conversation, and the customer's own saved answers: both are kept with the chats, not with the contacts book. */
export const CHAT_ACTIONS = new Set(['resolve', 'reopen', 'assign', 'takeOver', 'handBack', 'markRead']);
export const REPLY_ACTIONS = new Set(['saveReply', 'updateReply', 'deleteReply', 'releaseMember', 'setInboxSettings']);

export const CHAT: DomainActions = {
  fields: {
    resolve: ['contact', 'note'],
    reopen: ['contact'],
    takeOver: ['contact'],
    handBack: ['contact'],
    assign: ['contact', 'assignee', 'note'],
    reply: ['to', 'text'],
    sendTemplate: ['to', 'templateId', 'params', 'fallbacks', 'media', 'offerEndsAt'],
    saveReply: ['title', 'text'],
    updateReply: ['id', 'title', 'text'],
    deleteReply: ['id'],
    markRead: ['contact'],
    releaseMember: ['assignee'],
    setInboxSettings: ['reopenToAgent', 'pauseBot', 'autoAssign', 'agents', 'style', 'humanWord'],
    // The file itself travels beside these in a multipart form.
    sendFile: ['to', 'caption'],
  },
  sends: ['reply', 'sendTemplate', 'sendFile'],
};
