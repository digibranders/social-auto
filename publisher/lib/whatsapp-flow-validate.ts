/**
 * Whether a flow is complete enough to answer real people, as a list of plain sentences the team can act on. Publishing needs the list
 * to be empty. Pure: it reads the flow and the client's templates and groups, and changes nothing.
 */
import { placeholderCount, type Template } from './whatsapp-crm.js';
import {
  CONDITION_OPS,
  MAX_DELAY_MINUTES,
  MAX_FLOW_KEYWORDS,
  MIN_DELAY_MINUTES,
  NODE_TITLES,
  VARIABLE_NAME,
  cfgButtons,
  cfgParams,
  cfgString,
  edgeFrom,
  isWaiting,
  nodeById,
  portsOf,
  startNode,
  type FlowGraph,
  type FlowNode,
} from './whatsapp-flow-model.js';

export interface ValidationContext {
  templates: readonly Pick<Template, 'id' | 'name' | 'status' | 'body' | 'unsendable'>[];
  groups: readonly string[];
}

const clip = (value: string, max = 28): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/** How a step is named in a sentence: its title and the first words it says, such as Send Text "Hello there". */
export function describeNode(node: FlowNode): string {
  const said = cfgString(node, 'text') || cfgString(node, 'question') || cfgString(node, 'assignee') || cfgString(node, 'name') || cfgString(node, 'addToGroup');
  return said ? `${NODE_TITLES[node.type]} "${clip(said.replace(/\s+/g, ' '))}"` : NODE_TITLES[node.type];
}

/** Steps that can be reached from Start, by following every connection (and every Jump To). */
export function reachable(flow: FlowGraph): Set<string> {
  const start = startNode(flow);
  const seen = new Set<string>();
  if (!start) return seen;
  const queue = [start.id];
  while (queue.length) {
    const id = queue.pop() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const e of flow.edges) if (e.from === id) queue.push(e.to);
    const node = nodeById(flow, id);
    if (node?.type === 'jumpTo') queue.push(cfgString(node, 'nodeId'));
  }
  return seen;
}

/** Groups of steps that lead back to themselves without ever waiting for the person or the clock: they would run until the safety stop. */
function loopsWithoutWaiting(flow: FlowGraph): FlowNode[] {
  const next = new Map<string, string[]>();
  for (const node of flow.nodes) {
    if (isWaiting(node.type)) continue; // a step that waits breaks the cycle
    const targets = flow.edges.filter((e) => e.from === node.id).map((e) => e.to);
    if (node.type === 'jumpTo') targets.push(cfgString(node, 'nodeId'));
    next.set(node.id, targets);
  }
  const state = new Map<string, 'open' | 'done'>();
  const inLoop = new Set<string>();
  const walk = (id: string, path: string[]): void => {
    const known = state.get(id);
    if (known === 'done') return;
    if (known === 'open') {
      for (const member of path.slice(path.indexOf(id))) inLoop.add(member);
      return;
    }
    state.set(id, 'open');
    for (const target of next.get(id) ?? []) if (next.has(target)) walk(target, [...path, id]);
    state.set(id, 'done');
  };
  for (const id of next.keys()) walk(id, []);
  return flow.nodes.filter((n) => inLoop.has(n.id));
}

function checkNode(node: FlowNode, flow: FlowGraph, context: ValidationContext, say: (message: string) => void): void {
  const label = describeNode(node);
  const variable = (value: string, what: string): void => {
    if (!value) say(`${label} needs ${what}.`);
    else if (!VARIABLE_NAME.test(value)) say(`${label}: "${clip(value)}" is not a valid variable name. Use letters, numbers and underscores, starting with a letter.`);
  };
  const buttons = (): void => {
    const list = cfgButtons(node);
    if (list.length < 1 || list.length > 3) say(`${label} needs one to three buttons.`);
    if (list.some((b) => !b)) say(`${label} has a button with no words.`);
    if (new Set(list.map((b) => b.toLowerCase())).size !== list.length) say(`${label} has two buttons with the same words.`);
  };
  switch (node.type) {
    case 'sendText':
      if (!cfgString(node, 'text').trim()) say(`${label} has no message.`);
      break;
    case 'sendButtons':
      if (!cfgString(node, 'text').trim()) say(`${label} has no message.`);
      buttons();
      break;
    case 'sendTemplate': {
      const template = context.templates.find((t) => t.id === cfgString(node, 'templateId'));
      if (!cfgString(node, 'templateId')) say(`${label} has no template chosen.`);
      else if (!template) say(`${label} uses a template that does not exist any more.`);
      else if (template.status !== 'approved') say(`The template "${template.name}" in ${label} is not approved by Meta yet, so it cannot be sent.`);
      else if (template.unsendable) say(`The template "${template.name}" in ${label} cannot be sent from here. ${template.unsendable}`);
      else {
        let count = 0;
        try {
          count = placeholderCount(template.body);
        } catch {
          count = 0;
        }
        const params = cfgParams(node);
        if (params.length < count || params.slice(0, count).some((p) => !p.trim())) say(`${label} needs a value for each of the ${count} variable(s) of the template "${template.name}".`);
      }
      break;
    }
    case 'askText':
    case 'askNumber':
    case 'askEmail':
    case 'askPhone':
      if (!cfgString(node, 'question').trim()) say(`${label} has no question.`);
      variable(cfgString(node, 'variable'), 'a variable name to keep the answer in');
      if (node.type !== 'askText' && !cfgString(node, 'retryText').trim()) say(`${label} has no text for an answer that is not valid.`);
      break;
    case 'askButtonOption':
      if (!cfgString(node, 'question').trim()) say(`${label} has no question.`);
      buttons();
      if (cfgString(node, 'variable') && !VARIABLE_NAME.test(cfgString(node, 'variable'))) say(`${label}: "${clip(cfgString(node, 'variable'))}" is not a valid variable name.`);
      break;
    case 'condition':
      variable(cfgString(node, 'variable'), 'a variable to look at');
      if (!(CONDITION_OPS as readonly string[]).includes(cfgString(node, 'op'))) say(`${label} has no comparison chosen.`);
      else if (cfgString(node, 'op') !== 'isEmpty' && !cfgString(node, 'value').trim()) say(`${label} has no value to compare with.`);
      break;
    case 'setVariable':
      variable(cfgString(node, 'name'), 'a variable name');
      break;
    case 'delay': {
      const minutes = node.config['minutes'];
      if (typeof minutes !== 'number' || minutes < MIN_DELAY_MINUTES || minutes > MAX_DELAY_MINUTES) say(`${label} needs a wait of ${MIN_DELAY_MINUTES} to ${MAX_DELAY_MINUTES} minutes.`);
      break;
    }
    case 'updateContact': {
      const group = cfgString(node, 'addToGroup');
      if (!group && !cfgString(node, 'name')) say(`${label} has nothing to change: choose a group or write a name.`);
      if (group && !context.groups.includes(group)) say(`${label}: the group "${clip(group)}" does not exist.`);
      break;
    }
    case 'assignToAgent':
      if (!cfgString(node, 'assignee').trim()) say(`${label} has no person to assign the chat to.`);
      break;
    case 'jumpTo': {
      const target = nodeById(flow, cfgString(node, 'nodeId'));
      if (!cfgString(node, 'nodeId')) say(`${label} has no step to jump to.`);
      else if (!target) say(`${label} jumps to a step that is not there any more.`);
      else if (target.type === 'start') say(`${label} cannot jump back to Start.`);
      break;
    }
    case 'start':
    case 'end':
      break;
  }
  for (const port of portsOf(node)) {
    if (port.branch && !edgeFrom(flow, node.id, port.id)) say(`The "${port.label}" output of ${label} is not connected to anything.`);
  }
}

/** Everything that stops this flow going live, one plain sentence each. An empty list means it can be published. */
export function validateFlow(flow: FlowGraph, context: ValidationContext): string[] {
  const problems: string[] = [];
  const say = (message: string): void => {
    if (!problems.includes(message)) problems.push(message);
  };
  const start = startNode(flow);
  if (!start) say('The flow has no Start step.');
  if (!flow.trigger) say('The flow has no trigger. Open the Start step and add keywords, or choose first messages from new contacts.');
  else if (flow.trigger.type === 'keywords') {
    if (flow.trigger.keywords.length === 0) say('The Start step has no keywords. Add at least one, or choose first messages from new contacts.');
    if (flow.trigger.keywords.length > MAX_FLOW_KEYWORDS) say(`The Start step has more than ${MAX_FLOW_KEYWORDS} keywords.`);
  }
  if (start && !edgeFrom(flow, start.id, 'next')) say('The Start step is not connected to anything.');
  const live = reachable(flow);
  for (const node of flow.nodes) {
    if (node.type === 'start') continue;
    if (!live.has(node.id)) say(`${describeNode(node)} cannot be reached from Start. Connect it, or delete it.`);
    checkNode(node, flow, context, say);
  }
  const loops = loopsWithoutWaiting(flow);
  if (loops.length) say(`These steps lead back to each other without waiting for the person, so the flow would loop: ${loops.map(describeNode).join(', ')}. Add a question, buttons or a delay inside the loop.`);
  if (flow.nodes.filter((n) => n.type !== 'start').length === 0) say('The flow has no steps yet. Drag a step onto the canvas and connect it to Start.');
  return problems;
}

/** The ids of the steps a list of problems is about, for highlighting; computed by checking each step on its own. */
export function problemNodeIds(flow: FlowGraph, context: ValidationContext): string[] {
  const live = reachable(flow);
  const loops = new Set(loopsWithoutWaiting(flow).map((n) => n.id));
  return flow.nodes.filter((node) => {
    if (node.type === 'start') return !flow.trigger || (flow.trigger.type === 'keywords' && flow.trigger.keywords.length === 0) || !edgeFrom(flow, node.id, 'next');
    let bad = !live.has(node.id) || loops.has(node.id);
    checkNode(node, flow, context, () => {
      bad = true;
    });
    return bad;
  }).map((n) => n.id);
}
