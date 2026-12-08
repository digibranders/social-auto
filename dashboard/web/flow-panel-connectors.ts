/** The settings forms of the steps that talk to other services: Web Request, Add Row to Sheet and Find Row in Sheet. */
import { HTTP_METHODS, MAX_HTTP_BODY, MAX_SAVE_ANSWERS, MAX_SHEET_VALUES, type GraphNode } from '../shared/flow-graph.ts';
import { cleanColumn, connectionOptions, splitHeaders } from './connectors-logic.ts';
import { choose, field, list, str, textArea, textInput } from './flow-panel-fields.ts';
import type { PanelContext } from './flow-panel.ts';
import { openModal } from './modal.ts';
import { button, h } from './ui.ts';

interface Pair {
  a: string;
  b: string;
}

/** Reads a list of two-part answers (variable and path, or variable and column) from a step's settings, ignoring anything that is not text. */
function pairs(node: GraphNode, key: string, first: string, second: string): Pair[] {
  const raw = node.config[key];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): Pair[] => {
    const o = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {};
    return [{ a: typeof o[first] === 'string' ? (o[first] as string) : '', b: typeof o[second] === 'string' ? (o[second] as string) : '' }];
  });
}

function pairEditor(ctx: PanelContext, redraw: () => void, spec: { key: string; first: string; second: string; label: string; aHint: string; bHint: string; note: string; add: string }): HTMLElement {
  const rows = pairs(ctx.node, spec.key, spec.first, spec.second);
  const write = (next: Pair[]): void => ctx.config({ ...ctx.node.config, [spec.key]: next.map((p) => ({ [spec.first]: p.a, [spec.second]: p.b })) });
  const edit = (index: number, part: 'a' | 'b', value: string): void => write(pairs(ctx.node, spec.key, spec.first, spec.second).map((p, i) => (i === index ? { ...p, [part]: value } : p)));
  return h(
    'div',
    { class: 'fp-field' },
    h('span', { class: 'fp-label' }, `${spec.label} (${rows.length} of ${MAX_SAVE_ANSWERS})`),
    ...rows.map((row, index) =>
      h(
        'div',
        { class: 'fp-pair' },
        textInput(row.a, spec.aHint, 30, (v) => edit(index, 'a', v), ctx.readOnly),
        textInput(row.b, spec.bHint, spec.second === 'column' ? 1 : 120, (v) => edit(index, 'b', spec.second === 'column' ? cleanColumn(v) : v), ctx.readOnly),
        ctx.readOnly ? h('span', {}) : button('×', 'btn btn-icon', () => { write(pairs(ctx.node, spec.key, spec.first, spec.second).filter((_p, i) => i !== index)); redraw(); }, `Remove row ${index + 1}`),
      ),
    ),
    ctx.readOnly || rows.length >= MAX_SAVE_ANSWERS ? null : button(spec.add, 'btn', () => { write([...pairs(ctx.node, spec.key, spec.first, spec.second), { a: '', b: '' }]); redraw(); }),
    h('small', { class: 'muted' }, spec.note),
  );
}

function valueRows(ctx: PanelContext, redraw: () => void): HTMLElement {
  const values = list(ctx.node, 'values');
  const write = (next: string[]): void => ctx.config({ ...ctx.node.config, values: next });
  return h(
    'div',
    { class: 'fp-field' },
    h('span', { class: 'fp-label' }, `Cell values, in column order (${values.length} of ${MAX_SHEET_VALUES})`),
    ...values.map((value, index) =>
      h('div', { class: 'fp-row' }, textInput(value, '{{name}}', 200, (v) => write(list(ctx.node, 'values').map((x, i) => (i === index ? v : x))), ctx.readOnly), ctx.readOnly ? null : button('×', 'btn btn-icon', () => { write(list(ctx.node, 'values').filter((_x, i) => i !== index)); redraw(); }, `Remove value ${index + 1}`)),
    ),
    ctx.readOnly || values.length >= MAX_SHEET_VALUES ? null : button('Add a value', 'btn', () => { write([...list(ctx.node, 'values'), '']); redraw(); }),
    h('small', { class: 'muted' }, 'One cell each, left to right. Use {{variables}} to put in what the person said. A value that starts with = + - or @ is saved as plain text.'),
  );
}

function createSheetDialog(ctx: PanelContext, done: () => void): void {
  openModal('Create a new sheet', (modal) => {
    const title = h('input', { type: 'text', autocomplete: 'off', maxlength: '100', placeholder: 'Leads from WhatsApp' });
    const headers = h('input', { type: 'text', autocomplete: 'off', maxlength: '400', placeholder: 'Name, Phone, Interest' });
    const problem = h('p', { class: 'cx-sheet-error', role: 'alert' });
    const make = button('Create sheet', 'btn btn-primary', () => {
      if (!title.value.trim()) return void (problem.textContent = 'Give the sheet a name.');
      const names = splitHeaders(headers.value);
      if (names.length === 0) return void (problem.textContent = 'Write the column names, separated by commas.');
      make.disabled = true;
      problem.textContent = '';
      ctx.createSheet(title.value.trim(), names).then(
        (made) => {
          ctx.config({ ...ctx.node.config, spreadsheetId: made.id, sheet: made.sheet });
          modal.close();
          done();
        },
        (error: unknown) => {
          problem.textContent = error instanceof Error ? error.message : 'The sheet could not be created. Try again.';
          make.disabled = false;
        },
      );
    });
    return [
      h('p', { class: 'muted' }, 'This makes a new Google Sheet in the connected account, with the column names in its first row. Flows can only use sheets made here.'),
      h('label', { class: 'wa-field' }, h('span', { class: 'muted' }, 'Sheet name'), title),
      h('label', { class: 'wa-field' }, h('span', { class: 'muted' }, 'Column names'), headers, h('small', { class: 'muted' }, 'Separated by commas, up to 20.')),
      h('div', { class: 'actions' }, make, button('Cancel', 'btn btn-quiet', modal.close)),
      problem,
    ];
  });
}

/** The connection, spreadsheet and tab controls both sheet steps share. */
function sheetControls(ctx: PanelContext, redraw: () => void): HTMLElement[] {
  const set = (key: string, value: unknown): void => ctx.config({ ...ctx.node.config, [key]: value });
  const options = connectionOptions(ctx.connections, 'googleSheets');
  const connection = options.length
    ? field('Google account', choose([['', 'Choose an account'], ...options], str(ctx.node, 'connectionId'), (v) => set('connectionId', v), ctx.readOnly))
    : h('div', { class: 'fp-field' }, h('span', { class: 'fp-label' }, 'Google account'), h('p', { class: 'fp-note' }, 'No Google account is connected. ', button('Open Connectors to add one.', 'btn btn-quiet', ctx.openConnectors)));
  const create = ctx.readOnly || !str(ctx.node, 'connectionId') ? null : button('Create a new sheet', 'btn', () => createSheetDialog(ctx, redraw));
  return [
    connection,
    field('Spreadsheet id', textInput(str(ctx.node, 'spreadsheetId'), 'Pick a connection, then create a sheet', 100, (v) => set('spreadsheetId', v.trim()), ctx.readOnly), 'Only sheets made from here can be used. Choose an account first, then create one.'),
    ...(create ? [create] : []),
    field('Tab name', textInput(str(ctx.node, 'sheet'), 'Sheet1', 100, (v) => set('sheet', v), ctx.readOnly)),
  ];
}

export function connectorForm(ctx: PanelContext, redraw: () => void): HTMLElement {
  const { node, readOnly } = ctx;
  const set = (key: string, value: unknown): void => ctx.config({ ...ctx.node.config, [key]: value });
  const parts: HTMLElement[] = [];
  switch (node.type) {
    case 'httpRequest': {
      const method = str(node, 'method') || 'GET';
      parts.push(
        field('Method', choose(HTTP_METHODS.map((m): [string, string] => [m, m]), method, (v) => { set('method', v); redraw(); }, readOnly)),
        field('Web address', textInput(str(node, 'url'), 'https://example.com/api/orders/{{order}}', 500, (v) => set('url', v.trim()), readOnly), 'https only. {{variables}} work after the host name, not in it.'),
        field('Saved header', choose([['', 'None'], ...connectionOptions(ctx.connections, 'httpAuth')], str(node, 'connectionId'), (v) => set('connectionId', v), readOnly), 'Sent with the request, for a key or token. Add one under Connectors.'),
        ...(method === 'GET' ? [] : [field('Body (JSON)', textArea(str(node, 'body'), '{"name": "{{name}}"}', (v) => set('body', v), readOnly, 6, MAX_HTTP_BODY), `Up to ${MAX_HTTP_BODY} characters. {{variables}} are filled in.`)]),
        pairEditor(ctx, redraw, { key: 'saveAs', first: 'variable', second: 'path', label: 'Save answers', aHint: 'variable', bHint: 'data.id', note: 'Keep parts of the reply in variables. A path like data.id or items.0.name reads the JSON the service sends back.', add: 'Add an answer to keep' }),
        h('p', { class: 'muted' }, 'The success exit is used when the service answers with a 2xx code. Anything else, a timeout or a refused address takes the failed exit.'),
      );
      break;
    }
    case 'sheetsAddRow':
      parts.push(...sheetControls(ctx, redraw), valueRows(ctx, redraw));
      break;
    case 'sheetsLookup':
      parts.push(
        ...sheetControls(ctx, redraw),
        field('Look in column', textInput(str(node, 'column'), 'A', 1, (v) => set('column', cleanColumn(v)), readOnly), 'One letter, A to Z.'),
        field('For the value', textInput(str(node, 'value'), '{{phone}}', 200, (v) => set('value', v), readOnly), 'The first row with exactly this in that column is used.'),
        pairEditor(ctx, redraw, { key: 'returns', first: 'variable', second: 'column', label: 'Keep from the row', aHint: 'variable', bHint: 'B', note: 'Each variable gets what is in that column of the row found.', add: 'Add a column to keep' }),
      );
      break;
    default:
      break;
  }
  return h('div', { class: 'fp-form' }, ...parts);
}
