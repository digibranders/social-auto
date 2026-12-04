/**
 * The visual flows as cards on the Flows screen: name, state, how many steps and how it starts, who is in it right now, and the buttons to
 * edit, turn off, put in order or delete. New flow asks for a name and opens the builder.
 */
import type { CrmFlowGraph } from '../shared/flow-graph.ts';
import type { CrmUi } from './whatsapp-crm-page.ts';
import { triggerLabel } from './flow-canvas-logic.ts';
import { routeHash } from './route.ts';
import { button, h } from './ui.ts';

const STATE: Record<CrmFlowGraph['status'], [string, string]> = { draft: ['Draft', 'state-due'], active: ['Active', 'state-published'], archived: ['Archived', 'state-unknown'] };

const open = (brand: string, id: string): void => {
  location.hash = routeHash({ page: 'whatsapp', section: 'flows', brand, flowId: id });
};

function flowCard(ui: CrmUi, flow: CrmFlowGraph, index: number, all: readonly CrmFlowGraph[]): HTMLElement {
  const [label, tone] = STATE[flow.status];
  const steps = flow.nodes.filter((n) => n.type !== 'start').length;
  const move = (by: -1 | 1): void => {
    const ids = all.map((f) => f.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(index + by, 0, moved as string);
    void ui.run('reorderFlowGraphs', { ids }, 'Order saved');
  };
  const menu = h('details', { class: 'fl-menu' }, h('summary', { class: 'btn btn-icon', 'aria-label': 'More' }, '⋯'));
  const items = h('div', { class: 'fl-menu-items' });
  if (flow.status === 'active') items.append(button('Unpublish', 'btn btn-quiet', () => void ui.run('unpublishFlowGraph', { id: flow.id }, 'Unpublished')));
  if (index > 0) items.append(button('Try earlier', 'btn btn-quiet', () => move(-1)));
  if (index < all.length - 1) items.append(button('Try later', 'btn btn-quiet', () => move(1)));
  items.append(button('Delete', 'btn btn-quiet', () => {
    if (window.confirm(`Delete the flow "${flow.name}"? Anyone in the middle of it is left where they are.`)) void ui.run('deleteFlowGraph', { id: flow.id }, 'Flow deleted');
  }));
  menu.append(items);
  return h(
    'div',
    { class: 'fl-card' },
    h('div', { class: 'fl-main' }, h('b', {}, flow.name), h('span', { class: `pill ${tone}` }, label)),
    h('div', { class: 'muted fl-facts' }, `${steps} ${steps === 1 ? 'step' : 'steps'} · ${triggerLabel(flow.trigger).toLowerCase()} · ${flow.sessions} ${flow.sessions === 1 ? 'person' : 'people'} in it now`),
    h('div', { class: 'c-row' }, button('Edit', 'btn btn-primary', () => open(ui.data.brand, flow.id)), menu),
  );
}

/** The card above the keyword flows: every visual flow, in the order they are tried, and New flow. */
export function flowGraphList(ui: CrmUi): HTMLElement {
  const flows = ui.data.flowGraphs;
  const create = (): void => {
    const name = window.prompt('Name the new flow:', '')?.trim();
    if (!name) return;
    void ui.run('createFlowGraph', { name }, 'Flow created').then((done) => {
      if (done && typeof done['id'] === 'string') open(ui.data.brand, done['id']);
    });
  };
  return h(
    'div',
    { class: 'panel-card' },
    h('div', { class: 'c-row fl-head' }, h('h2', {}, `Flow builder (${flows.length})`), button('New flow', 'btn btn-primary', create)),
    h('p', { class: 'muted' }, 'Draw a conversation: ask questions, send buttons, wait, and hand over to a person. Flows are tried in the order shown, before the keyword flows below. A flow answers real people only while it is Active and publishing is switched on.'),
    flows.length === 0 ? h('p', { class: 'empty' }, 'No flows yet. Press New flow to draw the first one.') : h('div', { class: 'fl-list' }, ...flows.map((f, i) => flowCard(ui, f, i, flows))),
  );
}
