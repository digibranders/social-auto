/** What each flows action of /api/v1/whatsapp may carry, and which of them can start a message. */
import type { DomainActions } from './types.js';

export const FLOWS: DomainActions = {
  fields: {
    createFlow: ['name', 'keywords', 'reply', 'addToGroup', 'buttons'],
    setFlowEnabled: ['id', 'enabled'],
    deleteFlow: ['id'],
    createFlowGraph: ['name'],
    saveFlowGraph: ['id', 'name', 'trigger', 'nodes', 'edges'],
    validateFlowGraph: ['id'],
    publishFlowGraph: ['id'],
    unpublishFlowGraph: ['id'],
    deleteFlowGraph: ['id'],
    archiveFlowGraph: ['id'],
    restoreFlowGraph: ['id'],
    reorderFlowGraphs: ['ids'],
    createFlowWebhook: ['id'],
    setDefaultReply: ['kind', 'reply', 'buttons'],
    setDefaultEnabled: ['kind', 'enabled'],
    clearDefaultReply: ['kind'],
  },
  sends: ['publishFlowGraph'],
  sendsWhenEnabled: ['setFlowEnabled', 'setDefaultEnabled'],
};
