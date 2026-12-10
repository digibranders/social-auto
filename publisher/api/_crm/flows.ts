/** Keyword replies, visual flows and default replies: the actions of POST /api/whatsapp-crm that only change the document. */
import { clearDefaultReply, createFlow, deleteFlow, setDefaultEnabled, setDefaultReply, setFlowEnabled } from '../../lib/whatsapp-crm.js';
import { archiveFlowGraph, createFlowGraph, createFlowWebhook, deleteFlowGraph, publishFlowGraph, reorderFlowGraphs, restoreFlowGraph, saveFlowGraph, unpublishFlowGraph, validateFlowGraph } from '../../lib/whatsapp-flow-edit.js';
import type { Change } from './types.js';

export const FLOWS_ACTIONS: Record<string, Change> = {
  createFlow: (crm, b) => {
    const made = createFlow(crm, { name: b['name'], keywords: b['keywords'], reply: b['reply'], addToGroup: b['addToGroup'], buttons: b['buttons'] });
    return { crm: made.crm, extra: { id: made.flow.id } };
  },
  setFlowEnabled: (crm, b) => ({ crm: setFlowEnabled(crm, b['id'], b['enabled']) }),
  deleteFlow: (crm, b) => ({ crm: deleteFlow(crm, b['id']) }),
  createFlowGraph: (crm, b) => {
    const made = createFlowGraph(crm, { name: b['name'] });
    return { crm: made.crm, extra: { id: made.flow.id } };
  },
  saveFlowGraph: (crm, b) => ({ crm: saveFlowGraph(crm, { id: b['id'], name: b['name'], trigger: b['trigger'], nodes: b['nodes'], edges: b['edges'] }).crm }),
  validateFlowGraph: (crm, b, _now, connections) => ({ crm, extra: { ...validateFlowGraph(crm, b['id'], connections) } }),
  publishFlowGraph: (crm, b, now, connections) => ({ crm: publishFlowGraph(crm, b['id'], connections, now) }),
  createFlowWebhook: (crm, b) => {
    const made = createFlowWebhook(crm, b['id']);
    return { crm: made.crm, extra: { token: made.token } };
  },
  unpublishFlowGraph: (crm, b) => ({ crm: unpublishFlowGraph(crm, b['id']) }),
  deleteFlowGraph: (crm, b) => ({ crm: deleteFlowGraph(crm, b['id']) }),
  archiveFlowGraph: (crm, b) => ({ crm: archiveFlowGraph(crm, b['id']) }),
  restoreFlowGraph: (crm, b) => ({ crm: restoreFlowGraph(crm, b['id']) }),
  reorderFlowGraphs: (crm, b) => ({ crm: reorderFlowGraphs(crm, b['ids']) }),
  setDefaultReply: (crm, b) => ({ crm: setDefaultReply(crm, { kind: b['kind'], reply: b['reply'], buttons: b['buttons'] }) }),
  setDefaultEnabled: (crm, b) => ({ crm: setDefaultEnabled(crm, b['kind'], b['enabled']) }),
  clearDefaultReply: (crm, b) => ({ crm: clearDefaultReply(crm, b['kind']) }),
};
