/**
 * The right-hand panel of the flow builder: the settings of the chosen step, one small form per step type (and the trigger, for Start).
 * Typing changes the flow at once through `change`, without redrawing the form, so the cursor stays where it is. Adding or removing a
 * button redraws the form because the buttons themselves change.
 */
import type { CrmTemplate } from '../shared/whatsapp-crm.ts';
import { CONDITION_OPS, MAX_BUTTONS, MAX_BUTTON_LENGTH, type GraphNode, type GraphTrigger } from '../shared/flow-graph.ts';
import { NODE_META, summaryOf, typeId } from './flow-canvas-logic.ts';
import { button, h } from './ui.ts';

export interface PanelContext {
  /** Kept up to date by the page after every change, so the forms always read the latest settings. */
  node: GraphNode;
  trigger: GraphTrigger | null;
  templates: readonly CrmTemplate[];
  groups: readonly string[];
  /** The other steps a Jump To may go to. */
  targets: readonly GraphNode[];
  readOnly: boolean;
  config(config: Record<string, unknown>): void;
  /** Takes away a button together with its connection. */
  removeButton(index: number): void;
  setTrigger(trigger: GraphTrigger | null): void;
  remove(): void;
  close(): void;
}

const OP_LABEL: Record<(typeof CONDITION_OPS)[number], string> = { equals: 'equals', notEquals: 'does not equal', contains: 'contains', isEmpty: 'is empty', greaterThan: 'is greater than', lessThan: 'is less than' };

const field = (label: string, control: HTMLElement, hint?: string): HTMLElement => h('label', { class: 'fp-field' }, h('span', { class: 'fp-label' }, label), control, hint ? h('small', { class: 'muted' }, hint) : null);

function textInput(value: string, placeholder: string, max: number, on: (v: string) => void, disabled: boolean): HTMLInputElement {
  const el = h('input', { type: 'text', autocomplete: 'off', placeholder, maxlength: String(max) });
  el.value = value;
  el.disabled = disabled;
  el.addEventListener('input', () => on(el.value));
  return el;
}

function textArea(value: string, placeholder: string, on: (v: string) => void, disabled: boolean, rows = 4): HTMLTextAreaElement {
  const el = h('textarea', { placeholder, rows: String(rows), maxlength: '1024' });
  el.value = value;
  el.disabled = disabled;
  el.addEventListener('input', () => on(el.value));
  return el;
}

function choose(options: ReadonlyArray<[string, string]>, value: string, on: (v: string) => void, disabled: boolean): HTMLSelectElement {
  const el = h('select', {}, ...options.map(([v, label]) => h('option', { value: v }, label)));
  if (options.some(([v]) => v === value)) el.value = value;
  el.disabled = disabled;
  el.addEventListener('change', () => on(el.value));
  return el;
}

const str = (node: GraphNode, key: string): string => (typeof node.config[key] === 'string' ? (node.config[key] as string) : '');
const list = (node: GraphNode, key: string): string[] => (Array.isArray(node.config[key]) ? (node.config[key] as unknown[]).filter((x): x is string => typeof x === 'string') : []);

/** How many {{1}}, {{2}} a template's text has. */
export const placeholdersIn = (body: string): number => new Set([...body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => m[1])).size;

function triggerForm(ctx: PanelContext, redraw: () => void): HTMLElement {
  const { trigger } = ctx;
  const mode = trigger?.type === 'newContact' ? 'newContact' : 'keywords';
  const kind = choose([['keywords', 'A message with a keyword'], ['newContact', 'First message from a new contact']], mode, (v) => {
    ctx.setTrigger(v === 'newContact' ? { type: 'newContact' } : { type: 'keywords', keywords: [] });
    redraw();
  }, ctx.readOnly);
  const parts: HTMLElement[] = [field('Starts when', kind)];
  if (mode === 'keywords') {
    const keywords = trigger?.type === 'keywords' ? trigger.keywords : [];
    const set = (next: string[]): void => ctx.setTrigger({ type: 'keywords', keywords: next });
    const input = h('input', { type: 'text', autocomplete: 'off', placeholder: keywords.length >= 20 ? 'At most 20 keywords' : 'Type a keyword, press Enter', maxlength: '40' });
    input.disabled = ctx.readOnly || keywords.length >= 20;
    const add = (): void => {
      const word = input.value.trim().toLowerCase().replace(/,/g, '');
      if (word && !keywords.includes(word) && keywords.length < 20) {
        set([...keywords, word]);
        redraw();
      } else input.value = '';
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ',') {
        e.preventDefault();
        add();
      }
    });
    input.addEventListener('blur', add);
    parts.push(
      field('Keywords', input, 'Whole words, not case sensitive. Any message with one of them starts this flow.'),
      h('div', { class: 'fp-chips' }, ...keywords.map((k, i) => h('span', { class: 'fp-chip' }, k, ctx.readOnly ? null : button('×', 'fp-chip-x', () => { set(keywords.filter((_k, j) => j !== i)); redraw(); }, `Remove ${k}`)))),
    );
  } else parts.push(h('p', { class: 'muted' }, 'Answers the very first message of someone who is not a contact yet.'));
  return h('div', { class: 'fp-form' }, ...parts);
}

function buttonsForm(ctx: PanelContext, redraw: () => void): HTMLElement {
  const buttons = list(ctx.node, 'buttons');
  const rows = buttons.map((title, index) =>
    h('div', { class: 'fp-row' }, textInput(title, `Button ${index + 1}`, MAX_BUTTON_LENGTH, (v) => ctx.config({ ...ctx.node.config, buttons: list(ctx.node, 'buttons').map((b, i) => (i === index ? v : b)) }), ctx.readOnly), ctx.readOnly || buttons.length <= 1 ? null : button('×', 'btn btn-icon', () => { ctx.removeButton(index); redraw(); }, `Remove button ${index + 1}`)),
  );
  return h(
    'div',
    { class: 'fp-field' },
    h('span', { class: 'fp-label' }, `Buttons (${buttons.length} of ${MAX_BUTTONS})`),
    ...rows,
    ctx.readOnly || buttons.length >= MAX_BUTTONS ? null : button('Add a button', 'btn', () => { ctx.config({ ...ctx.node.config, buttons: [...list(ctx.node, 'buttons'), ''] }); redraw(); }),
    h('small', { class: 'muted' }, `Up to ${MAX_BUTTON_LENGTH} characters each. Every button is an exit you connect on the canvas.`),
  );
}

function nodeForm(ctx: PanelContext, redraw: () => void): HTMLElement {
  const { node, readOnly } = ctx;
  const set = (key: string, value: unknown): void => ctx.config({ ...ctx.node.config, [key]: value });
  const variableHint = 'Letters, numbers and underscores. Use it in any text as {{name}}.';
  const parts: HTMLElement[] = [];
  switch (node.type) {
    case 'sendText':
      parts.push(field('Message', textArea(str(node, 'text'), 'Hi {{name}}, thanks for writing!', (v) => set('text', v), readOnly, 6), 'Up to 1024 characters. {{name}} is the contact’s name; {{variable}} is anything you collected.'));
      break;
    case 'sendButtons':
      parts.push(field('Message', textArea(str(node, 'text'), 'What do you need?', (v) => set('text', v), readOnly)), buttonsForm(ctx, redraw));
      break;
    case 'sendTemplate': {
      const current = ctx.templates.find((t) => t.id === str(node, 'templateId'));
      const count = current ? placeholdersIn(current.body) : 0;
      const params = list(node, 'params');
      parts.push(
        field('Template', choose([['', 'Choose a template'], ...ctx.templates.map((t): [string, string] => [t.id, t.status !== 'approved' ? `${t.name} (not approved)` : t.unsendable ? `${t.name} (cannot be sent from here)` : t.name])], str(node, 'templateId'), (v) => { set('templateId', v); redraw(); }, readOnly), 'Only templates Meta has approved can be sent. It works outside the 24 hours and counts against the day’s limit.'),
        ...(current ? [h('p', { class: 'fp-preview' }, current.body)] : []),
        ...Array.from({ length: count }, (_x, i) => field(`Value for {{${i + 1}}}`, textInput(params[i] ?? '', '{{name}}', 200, (v) => set('params', Array.from({ length: count }, (_y, j) => (j === i ? v : (list(ctx.node, 'params')[j] ?? '')))), readOnly))),
      );
      break;
    }
    case 'askText':
    case 'askNumber':
    case 'askEmail':
    case 'askPhone':
      parts.push(
        field('Question', textArea(str(node, 'question'), 'What is your name?', (v) => set('question', v), readOnly)),
        field('Keep the answer in', textInput(str(node, 'variable'), 'name', 30, (v) => set('variable', v), readOnly), variableHint),
        field('If the answer is not valid', textArea(str(node, 'retryText'), 'Sorry, that does not look right. Please try again.', (v) => set('retryText', v), readOnly, 2), 'Asked again up to twice, then the invalid exit is used.'),
      );
      break;
    case 'askButtonOption':
      parts.push(field('Question', textArea(str(node, 'question'), 'Which size?', (v) => set('question', v), readOnly)), buttonsForm(ctx, redraw), field('Keep the choice in (optional)', textInput(str(node, 'variable'), 'size', 30, (v) => set('variable', v), readOnly), variableHint), h('p', { class: 'muted' }, 'Words that are not a button are asked again up to twice, then the invalid exit is used.'));
      break;
    case 'condition': {
      const op = choose(CONDITION_OPS.map((o): [string, string] => [o, OP_LABEL[o]]), str(node, 'op'), (v) => { set('op', v); redraw(); }, readOnly);
      parts.push(field('Variable', textInput(str(node, 'variable'), 'plan', 30, (v) => set('variable', v), readOnly), 'The variable to look at.'), field('Comparison', op), ...(str(node, 'op') === 'isEmpty' ? [] : [field('Value', textInput(str(node, 'value'), 'pro', 200, (v) => set('value', v), readOnly), 'Greater and less than compare numbers.')]));
      break;
    }
    case 'setVariable':
      parts.push(field('Variable', textInput(str(node, 'name'), 'plan', 30, (v) => set('name', v), readOnly), variableHint), field('Value', textInput(str(node, 'value'), 'pro', 500, (v) => set('value', v), readOnly), 'Can use other variables, such as Hello {{name}}.'));
      break;
    case 'delay': {
      const minutes = h('input', { type: 'number', min: '1', max: '1440', step: '1' });
      minutes.value = String(typeof node.config['minutes'] === 'number' ? node.config['minutes'] : 5);
      minutes.disabled = readOnly;
      minutes.addEventListener('input', () => set('minutes', Number(minutes.value)));
      parts.push(field('Wait (minutes)', minutes, '1 to 1440. A timer on the server checks every 15 minutes, so it can be up to 15 minutes late. If the 24 hours have closed by then, messages that are not templates are not sent.'));
      break;
    }
    case 'updateContact':
      parts.push(field('Add to group', choose([['', 'No group'], ...ctx.groups.map((g): [string, string] => [g, g])], str(node, 'addToGroup'), (v) => set('addToGroup', v), readOnly), 'Never changes whether the person agreed to marketing messages.'), field('Set the name', textInput(str(node, 'name'), '{{name}}', 80, (v) => set('name', v), readOnly)));
      break;
    case 'assignToAgent':
      parts.push(field('Give the chat to', textInput(str(node, 'assignee'), 'Meera', 40, (v) => set('assignee', v), readOnly), 'The name of a person on the team, as it appears in the chat list.'));
      break;
    case 'jumpTo':
      parts.push(field('Go to', choose([['', 'Choose a step'], ...ctx.targets.map((t): [string, string] => [t.id, `${NODE_META[t.type].title} · ${summaryOf(t)}`])], str(node, 'nodeId'), (v) => set('nodeId', v), readOnly)));
      break;
    case 'end':
      parts.push(h('p', { class: 'muted' }, 'The conversation ends here. Nothing more is sent.'));
      break;
    case 'start':
      break;
  }
  return h('div', { class: 'fp-form' }, ...parts);
}

/** Draws the panel for one step. */
export function nodePanel(ctx: PanelContext): HTMLElement {
  const meta = NODE_META[ctx.node.type];
  const body = h('div', { class: 'fp-body' });
  const redraw = (): void => {
    body.replaceChildren(ctx.node.type === 'start' ? triggerForm(ctx, redraw) : nodeForm(ctx, redraw));
  };
  redraw();
  return h(
    'div',
    { class: 'fp' },
    h('div', { class: 'fp-head' }, h('div', {}, h('div', { class: 'fp-title' }, meta.title), h('div', { class: 'fc-type' }, typeId(ctx.node.type))), button('Close', 'btn', ctx.close)),
    h('p', { class: 'muted' }, meta.hint),
    body,
    ctx.readOnly || ctx.node.type === 'start' ? null : h('div', { class: 'fp-foot' }, button('Delete node', 'btn', ctx.remove)),
  );
}
