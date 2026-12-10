/**
 * Whether a flow is complete enough to answer real people, as a list of plain sentences the team can act on. Publishing needs the list
 * to be empty. Pure: it reads the flow and the client's templates and groups, and changes nothing.
 */
import type { Template } from './whatsapp-crm.js';
import { automationProblem, slotsOf, type TemplateShape } from './whatsapp-template-shape.js';
import { readStepExtras } from './whatsapp-sequences.js';
import { checkTemplateUrl, isColumn, isPath } from './whatsapp-flow-io.js';
import { safePattern } from './whatsapp-flow-match.js';
import { isClock, isTimezone, readCoordinate } from './whatsapp-flow-blocks.js';
import {
  CONDITION_OPS,
  MAX_DELAY_MINUTES,
  MAX_FLOW_KEYWORDS,
  HTTP_METHODS,
  MAX_HTTP_BODY,
  MIN_DELAY_MINUTES,
  NODE_TITLES,
  VARIABLE_NAME,
  DETAIL_FIELDS,
  branchesOf,
  cfgButtons,
  cfgList,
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
  templates: readonly (Pick<Template, 'id' | 'name' | 'status' | 'body' | 'unsendable'> & Partial<TemplateShape>)[];
  groups: readonly string[];
  /** The client's flows, for Go to Flow. When it is left out, the checks that need it are skipped. */
  flows?: readonly FlowGraph[];
  /** The client's saved connections. When it is left out, the checks that need it are skipped. */
  connections?: readonly { id: string; kind: 'googleSheets' | 'httpAuth'; status: 'ok' | 'needsReconnect'; label: string }[];
}

/** The {variable, <other>} pairs of a step's settings. */
const savedPairs = (node: FlowNode, key: string, other: 'path' | 'column'): Array<{ variable: string; other: string }> =>
  (Array.isArray(node.config[key]) ? (node.config[key] as unknown[]) : []).flatMap((entry) => {
    const e = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {};
    return [{ variable: typeof e['variable'] === 'string' ? e['variable'] : '', other: typeof e[other] === 'string' ? (e[other] as string) : '' }];
  });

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

/** The flows a run can move to from Start without ever waiting for the person or the clock. */
function movesAtOnce(flow: FlowGraph): string[] {
  const start = startNode(flow);
  const seen = new Set<string>();
  const targets: string[] = [];
  const queue = start ? [start.id] : [];
  while (queue.length) {
    const id = queue.pop() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = nodeById(flow, id);
    if (!node || isWaiting(node.type)) continue;
    if (node.type === 'goToFlow') targets.push(cfgString(node, 'flowId'));
    if (node.type === 'jumpTo') queue.push(cfgString(node, 'nodeId'));
    for (const e of flow.edges) if (e.from === id) queue.push(e.to);
  }
  return targets;
}

/** Whether moving to `target` can bring a run straight back to `flow`, through live flows, without anyone writing or any wait. */
function comesStraightBack(flow: FlowGraph, target: string, flows: readonly FlowGraph[]): boolean {
  const seen = new Set<string>();
  const queue = [target];
  while (queue.length) {
    const id = queue.pop() as string;
    if (id === flow.id) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    const next = flows.find((f) => f.id === id && f.status === 'active');
    if (next) queue.push(...movesAtOnce(next));
  }
  return false;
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
  const connection = (id: string, kind: 'googleSheets' | 'httpAuth', what: string): void => {
    if (!context.connections) return;
    const found = context.connections.find((c) => c.id === id);
    if (!found) say(`${label} uses ${what} that does not exist any more. Choose another, or connect it again under Connectors.`);
    else if (found.kind !== kind) say(`${label} must use ${what}, but the one chosen is something else.`);
    else if (found.status === 'needsReconnect') say(`The connection "${clip(found.label)}" used by ${label} needs to be connected again. Open Connectors and reconnect it.`);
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
      // A saved file is uploaded to Meta again when needed, and an offer's end is counted from the send.
      else if (automationProblem(template, readStepExtras(node.config))) say(`The template "${template.name}" in ${label}: ${automationProblem(template, readStepExtras(node.config))}`);
      else {
        const count = slotsOf(template).length;
        const params = cfgParams(node);
        if (params.length < count || params.slice(0, count).some((p) => !p.trim())) say(`${label} needs a value for each of the ${count} variable(s) of the template "${template.name}".`);
      }
      break;
    }
    case 'askText':
    case 'askNumber':
    case 'askEmail':
    case 'askPhone':
    case 'askDate':
    case 'askKeyword':
    case 'askUrl':
    case 'askFile':
    case 'askLocation':
      if (!cfgString(node, 'question').trim()) say(`${label} has no question.`);
      variable(cfgString(node, 'variable'), 'a variable name to keep the answer in');
      if (node.type !== 'askText' && !cfgString(node, 'retryText').trim()) say(`${label} has no text for an answer that is not valid.`);
      if (node.type === 'askKeyword' && !cfgList(node, 'keywords').some((w) => w.trim())) say(`${label} needs at least one word to accept.`);
      break;
    case 'sendList':
    case 'askListOption': {
      if (!cfgString(node, node.type === 'sendList' ? 'text' : 'question').trim()) say(`${label} has no ${node.type === 'sendList' ? 'message' : 'question'}.`);
      if (!cfgString(node, 'button').trim()) say(`${label} needs the words on its button, which opens the list.`);
      const titles = (Array.isArray(node.config['rows']) ? (node.config['rows'] as Array<{ title?: unknown }>) : []).map((r) => (typeof r.title === 'string' ? r.title.trim() : ''));
      if (titles.length < 1 || titles.length > 10) say(`${label} needs one to ten choices.`);
      if (titles.some((t) => !t)) say(`${label} has a choice with no words.`);
      if (new Set(titles.map((t) => t.toLowerCase())).size !== titles.length) say(`${label} has two choices with the same words.`);
      if (cfgString(node, 'variable') && !VARIABLE_NAME.test(cfgString(node, 'variable'))) say(`${label}: "${clip(cfgString(node, 'variable'))}" is not a valid variable name.`);
      break;
    }
    case 'sendMedia': {
      const problem = checkTemplateUrl(cfgString(node, 'url'));
      if (problem) say(`${label} ${problem}`);
      break;
    }
    case 'sendLocation':
      if (readCoordinate(cfgString(node, 'latitude'), 90) === null) say(`${label} needs a latitude, a number from -90 to 90.`);
      if (readCoordinate(cfgString(node, 'longitude'), 180) === null) say(`${label} needs a longitude, a number from -180 to 180.`);
      break;
    case 'switch': {
      variable(cfgString(node, 'variable'), 'a variable to look at');
      const cases = cfgList(node, 'cases').map((c) => c.trim().toLowerCase());
      if (cases.length < 1) say(`${label} needs at least one case.`);
      if (cases.some((c) => !c)) say(`${label} has a case with no value.`);
      if (new Set(cases).size !== cases.length) say(`${label} has the same case twice.`);
      break;
    }
    case 'businessHours':
      if (!isTimezone(cfgString(node, 'timezone'))) say(`${label} has a time zone that is not known, such as Asia/Kolkata.`);
      if (!Array.isArray(node.config['days']) || node.config['days'].length === 0) say(`${label} needs at least one open day.`);
      if (!isClock(cfgString(node, 'from')) || !isClock(cfgString(node, 'to')) || cfgString(node, 'from') === cfgString(node, 'to')) say(`${label} needs an opening and a closing time that differ.`);
      break;
    case 'dateTime':
      variable(cfgString(node, 'variable'), 'a variable name to keep it in');
      if (!isTimezone(cfgString(node, 'timezone'))) say(`${label} has a time zone that is not known, such as Asia/Kolkata.`);
      break;
    case 'goToFlow': {
      const id = cfgString(node, 'flowId');
      if (!id) say(`${label} has no flow to go to.`);
      else if (id === flow.id) say(`${label} goes to this flow itself. Use Jump To for that.`);
      else if (context.flows) {
        const target = context.flows.find((f) => f.id === id);
        if (!target) say(`${label} goes to a flow that is not there any more.`);
        else if (target.status !== 'active') say(`${label} goes to "${clip(target.name)}", which is not live. Put that flow live first.`);
        else if (comesStraightBack(flow, id, context.flows)) say(`${label}: the flows would go round in a circle without waiting for anyone.`);
      }
      break;
    }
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
      const removed = cfgString(node, 'removeFromGroup');
      const details = Array.isArray(node.config['details']) ? (node.config['details'] as Array<{ field?: unknown; value?: unknown }>) : [];
      if (!group && !removed && !cfgString(node, 'name') && cfgList(node, 'tags').length === 0 && details.length === 0) say(`${label} has nothing to change: choose a group, a tag or a detail, or write a name.`);
      for (const name of [group, removed]) if (name && !context.groups.includes(name)) say(`${label}: the group "${clip(name)}" does not exist.`);
      for (const detail of details) {
        const field = typeof detail.field === 'string' ? detail.field : '';
        if (!(DETAIL_FIELDS as readonly string[]).includes(field) && !field.startsWith('custom:')) say(`${label}: choose which detail to set.`);
        if (typeof detail.value !== 'string' || !detail.value.trim()) say(`${label} has a detail with no value.`);
      }
      break;
    }
    case 'assignToAgent':
      if (!cfgString(node, 'mode') && !cfgString(node, 'assignee').trim()) say(`${label} has no person to assign the chat to.`);
      break;
    case 'httpRequest': {
      const method = cfgString(node, 'method');
      if (!(HTTP_METHODS as readonly string[]).includes(method)) say(`${label} has no method chosen.`);
      const problem = checkTemplateUrl(cfgString(node, 'url'));
      if (problem) say(`${label} ${problem}`);
      const body = cfgString(node, 'body');
      if (method !== 'GET' && body.trim()) {
        if (body.length > MAX_HTTP_BODY) say(`${label} has a body longer than ${MAX_HTTP_BODY} characters.`);
        else {
          try {
            JSON.parse(body.replace(/\{\{\s*[A-Za-z_][A-Za-z0-9_]*\s*\}\}/g, 'x'));
          } catch {
            say(`${label} has a body that is not valid JSON. Keep each {{variable}} inside quotes, such as "name": "{{name}}".`);
          }
        }
      }
      for (const entry of savedPairs(node, 'saveAs', 'path')) {
        if (!VARIABLE_NAME.test(entry.variable)) say(`${label}: "${clip(entry.variable)}" is not a valid variable name for a saved answer.`);
        if (!isPath(entry.other)) say(`${label}: "${clip(entry.other)}" is not a valid path in the answer. Use names and numbers separated by dots, such as data.id or items.0.name.`);
      }
      const saved = cfgString(node, 'connectionId');
      if (saved) connection(saved, 'httpAuth', 'a saved header');
      break;
    }
    case 'sheetsAddRow':
    case 'sheetsLookup': {
      const account = cfgString(node, 'connectionId');
      if (!account) say(`${label} needs a Google account. Connect one under Connectors, then choose it here.`);
      else connection(account, 'googleSheets', 'a Google account');
      if (!/^[A-Za-z0-9_-]{8,120}$/.test(cfgString(node, 'spreadsheetId'))) say(`${label} needs the sheet's id. Create a new sheet from the step, or paste the id of one made here.`);
      if (!cfgString(node, 'sheet').trim()) say(`${label} needs the name of the tab.`);
      if (node.type === 'sheetsAddRow') {
        const values = cfgList(node, 'values');
        if (values.length < 1 || values.every((v) => !v.trim())) say(`${label} needs at least one cell value.`);
        break;
      }
      if (!isColumn(cfgString(node, 'column'))) say(`${label} needs the column to look in, a letter such as B.`);
      if (!cfgString(node, 'value').trim()) say(`${label} needs a value to look for.`);
      const returns = savedPairs(node, 'returns', 'column');
      if (returns.length < 1) say(`${label} needs at least one value to keep from the row it finds.`);
      for (const entry of returns) {
        if (!VARIABLE_NAME.test(entry.variable)) say(`${label}: "${clip(entry.variable)}" is not a valid variable name for a value from the row.`);
        if (!isColumn(entry.other)) say(`${label}: "${clip(entry.other)}" is not a column. Use a letter such as C.`);
      }
      break;
    }
    case 'jumpTo': {
      const target = nodeById(flow, cfgString(node, 'nodeId'));
      if (!cfgString(node, 'nodeId')) say(`${label} has no step to jump to.`);
      else if (!target) say(`${label} jumps to a step that is not there any more.`);
      else if (target.type === 'start') say(`${label} cannot jump back to Start.`);
      break;
    }
    case 'waitForStatus': {
      const minutes = node.config['minutes'];
      if (typeof minutes !== 'number' || minutes < MIN_DELAY_MINUTES || minutes > MAX_DELAY_MINUTES) say(`${label} needs a wait of ${MIN_DELAY_MINUTES} to ${MAX_DELAY_MINUTES} minutes.`);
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
  else if (flow.trigger.type === 'templateButton') {
    const branches = start ? branchesOf(start.config) : [];
    if (branches.length === 0) say('Choose at least one template button on the Start step.');
    for (const branch of branches) {
      const template = context.templates.find((t) => t.id === branch.templateId);
      if (!template) say('The Start step uses a template that does not exist any more.');
      else if (!(template.buttons ?? []).some((b) => b.toLowerCase() === branch.button.toLowerCase())) say(`The template "${template.name}" has no quick-reply button "${clip(branch.button)}".`);
    }
    if (start && !flow.edges.some((e) => e.from === start.id)) say('The Start step is not connected to anything.');
  } else if (flow.trigger.type === 'ad') {
    if (flow.trigger.adIds?.length === 0) say('Add at least one ad ID on the Start step, or choose any ad.');
  } else if (flow.trigger.type === 'keywords') {
    if (flow.trigger.regex) for (const pattern of flow.trigger.keywords) if (!safePattern(pattern)) say(`The pattern "${clip(pattern)}" cannot be used. Keep it simple: no repeating of a group, at most two of * and +, three of * + ? and {n}, and five of |.`);
    if (flow.trigger.keywords.length === 0) say('The Start step has no keywords. Add at least one, or choose first messages from new contacts.');
    if (flow.trigger.keywords.length > MAX_FLOW_KEYWORDS) say(`The Start step has more than ${MAX_FLOW_KEYWORDS} keywords.`);
  }
  if (start && flow.trigger?.type !== 'templateButton' && !edgeFrom(flow, start.id, 'next')) say('The Start step is not connected to anything.');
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
    if (node.type === 'start') return !flow.trigger || (flow.trigger.type === 'keywords' && flow.trigger.keywords.length === 0) || !flow.edges.some((e) => e.from === node.id);
    let bad = !live.has(node.id) || loops.has(node.id);
    checkNode(node, flow, context, () => {
      bad = true;
    });
    return bad;
  }).map((n) => n.id);
}
