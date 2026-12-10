/**
 * Changes to a client's visual flows, as pure functions on the customer book (the API in api/whatsapp-crm.ts saves the result).
 * Creating, saving, publishing, turning off, deleting and ordering. Publishing is refused while the flow has problems.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { CrmError, type CrmFile } from './whatsapp-crm.js';
import { FlowShapeError, MAX_FLOW_GRAPHS, MAX_FLOW_NAME, parseFlowGraph, startNode, type FlowGraph } from './whatsapp-flow-model.js';
import { problemNodeIds, validateFlow, type ValidationContext } from './whatsapp-flow-validate.js';

/** Publishing was refused: the plain sentences say why. */
export class FlowProblemsError extends CrmError {
  readonly problems: string[];
  constructor(problems: string[]) {
    super('This flow cannot go live yet. Fix the problems listed.', 409);
    this.name = 'FlowProblemsError';
    this.problems = problems;
  }
}

const graphs = (crm: CrmFile): FlowGraph[] => crm.flowGraphs ?? [];
const withGraphs = (crm: CrmFile, list: FlowGraph[]): CrmFile => ({ ...crm, flowGraphs: list });
const contextOf = (crm: CrmFile, connections?: ValidationContext['connections']): ValidationContext => ({ templates: crm.templates, groups: crm.groups, flows: crm.flowGraphs ?? [], ...(connections ? { connections } : {}) });

export function flowGraphById(crm: CrmFile, id: unknown): FlowGraph {
  const found = typeof id === 'string' ? graphs(crm).find((f) => f.id === id) : undefined;
  if (!found) throw new CrmError('That flow does not exist.', 404);
  return found;
}

const replace = (crm: CrmFile, flow: FlowGraph): CrmFile => withGraphs(crm, graphs(crm).map((f) => (f.id === flow.id ? flow : f)));

const cleanName = (value: unknown): string => {
  const name = typeof value === 'string' ? value.trim().slice(0, MAX_FLOW_NAME) : '';
  if (!name) throw new CrmError('Give the flow a name.');
  return name;
};

export function createFlowGraph(crm: CrmFile, input: { name: unknown }, now: number = Date.now()): { crm: CrmFile; flow: FlowGraph } {
  const name = cleanName(input.name);
  if (graphs(crm).length >= MAX_FLOW_GRAPHS) throw new CrmError(`At most ${MAX_FLOW_GRAPHS} flows.`, 409);
  const priority = graphs(crm).reduce((top, f) => Math.max(top, f.priority + 1), 0);
  const flow: FlowGraph = { id: randomUUID(), name, status: 'draft', trigger: null, nodes: [{ id: 'start', type: 'start', x: 80, y: 200, config: {} }], edges: [], priority, createdAt: new Date(now).toISOString() };
  return { crm: withGraphs(crm, [...graphs(crm), flow]), flow };
}

/** Replaces a flow's name, trigger, steps and connections. The shape is checked; an incomplete draft is fine. A live flow must be turned off first. */
export function saveFlowGraph(crm: CrmFile, input: { id: unknown; name: unknown; trigger: unknown; nodes: unknown; edges: unknown }): { crm: CrmFile; flow: FlowGraph } {
  const current = flowGraphById(crm, input.id);
  if (current.status === 'active') throw new CrmError('This flow is live. Turn it off before changing it.', 409);
  if (current.status === 'archived') throw new CrmError('This flow is archived. Restore it before changing it.', 409);
  let flow: FlowGraph;
  try {
    flow = parseFlowGraph({ id: current.id, name: cleanName(input.name), status: current.status, trigger: input.trigger, nodes: input.nodes, edges: input.edges, priority: current.priority, createdAt: current.createdAt, publishedAt: current.publishedAt, hookHash: current.hookHash });
  } catch (error) {
    if (error instanceof FlowShapeError) throw new CrmError(error.message);
    throw error;
  }
  if (!startNode(flow)) throw new CrmError('The flow needs its Start step.');
  return { crm: replace(crm, flow), flow };
}

export function validateFlowGraph(crm: CrmFile, id: unknown, connections?: ValidationContext['connections']): { problems: string[]; nodes: string[] } {
  const flow = flowGraphById(crm, id);
  return { problems: validateFlow(flow, contextOf(crm, connections)), nodes: problemNodeIds(flow, contextOf(crm, connections)) };
}

/** `connections` is the client's saved connections (kept apart from the customer book); when given, a step that uses one that is gone or needs reconnecting blocks publishing. */
export function publishFlowGraph(crm: CrmFile, id: unknown, connections?: ValidationContext['connections'], now: number = Date.now()): CrmFile {
  const flow = flowGraphById(crm, id);
  if (flow.status === 'archived') throw new CrmError('This flow is archived. Restore it before putting it live.', 409);
  const problems = validateFlow(flow, contextOf(crm, connections));
  if (problems.length) throw new FlowProblemsError(problems);
  return replace(crm, { ...flow, status: 'active', publishedAt: new Date(now).toISOString() });
}

export function unpublishFlowGraph(crm: CrmFile, id: unknown): CrmFile {
  const flow = flowGraphById(crm, id);
  return replace(crm, { ...flow, status: 'draft' });
}

/** Gives a flow a new web address token. Only its hash is kept; the token is returned once, and any earlier one stops working. */
export function createFlowWebhook(crm: CrmFile, id: unknown): { crm: CrmFile; token: string } {
  const flow = flowGraphById(crm, id);
  if (flow.trigger?.type !== 'webhook') throw new CrmError('Choose "A web address is called" on the Start step and save first.', 409);
  const token = randomBytes(32).toString('base64url');
  return { crm: replace(crm, { ...flow, hookHash: hashHookToken(token) }), token };
}

export const hashHookToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/** Puts a flow away: it stops answering and cannot be changed until it is restored. */
export function archiveFlowGraph(crm: CrmFile, id: unknown): CrmFile {
  const flow = flowGraphById(crm, id);
  return replace(crm, { ...flow, status: 'archived' });
}

/** Brings an archived flow back, as a draft. */
export function restoreFlowGraph(crm: CrmFile, id: unknown): CrmFile {
  const flow = flowGraphById(crm, id);
  if (flow.status !== 'archived') throw new CrmError('That flow is not archived.', 409);
  return replace(crm, { ...flow, status: 'draft' });
}

export function deleteFlowGraph(crm: CrmFile, id: unknown): CrmFile {
  const flow = flowGraphById(crm, id);
  return withGraphs(crm, graphs(crm).filter((f) => f.id !== flow.id));
}

/** Sets the order the flows are tried in. The list must name every flow once. */
export function reorderFlowGraphs(crm: CrmFile, ids: unknown): CrmFile {
  const list = Array.isArray(ids) ? ids.filter((i): i is string => typeof i === 'string') : [];
  const all = graphs(crm);
  if (list.length !== all.length || new Set(list).size !== list.length || !all.every((f) => list.includes(f.id))) throw new CrmError('Send every flow once to put them in order.');
  return withGraphs(crm, all.map((f) => ({ ...f, priority: list.indexOf(f.id) })));
}
