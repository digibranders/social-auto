/**
 * The Connectors section of the WhatsApp page: a grid of apps a flow can use (Google Sheets, Web Request) and the list of accounts
 * and saved headers a client has connected. Secrets are typed once into a window and are never shown again.
 */
import type { CrmData } from '../shared/whatsapp-crm.ts';
import { accountRows, cardsOf, headerProblem, NOTICE_TEXT, safeRedirect, usedByMessage } from './connectors-logic.ts';
import { callCrm, reasonOf } from './crm-call.ts';
import { openModal } from './modal.ts';
import type { ConnectNotice } from './route.ts';
import { button, h } from './ui.ts';

export interface ConnectorsUi {
  data: CrmData;
  brand: string;
  notice: ConnectNotice | null;
  /** Reads the client's book again and redraws the page. */
  reload(): Promise<void>;
}

type Tab = 'apps' | 'accounts';
let tab: Tab = 'apps';

const message = (): HTMLElement => h('p', { class: 'bad-text', role: 'alert' });

/** Sends the person to Google to approve; `connectionId` reconnects an account that already exists. */
async function goToGoogle(brand: string, connectionId: string | null, fail: (text: string) => void): Promise<void> {
  const answer = await callCrm(brand, 'googleSheetsConnectUrl', connectionId ? { connectionId } : {});
  if (!answer.ok) return fail(reasonOf(answer));
  const target = safeRedirect(answer.body['url']);
  if (!target) return fail('Google gave an address this page will not open. Try again.');
  window.location.assign(target);
}

function googleDialog(ui: ConnectorsUi, connectionId: string | null): void {
  openModal(connectionId ? 'Reconnect Google Sheets' : 'Connect Google Sheets', (modal) => {
    const problem = message();
    const go = button('Continue to Google', 'btn btn-primary', () => {
      go.disabled = true;
      problem.textContent = '';
      void goToGoogle(ui.brand, connectionId, (text) => {
        problem.textContent = text;
        go.disabled = false;
      });
    });
    return [
      h('p', {}, 'Google will ask you to sign in and agree. We only touch sheets that are created from here, never the rest of your Drive.'),
      h('p', { class: 'muted' }, 'You can create a sheet from a flow step, and flows can add rows to it and look rows up in it. Anything you already have in Drive stays out of reach.'),
      h('div', { class: 'actions' }, go, button('Cancel', 'btn btn-quiet', modal.close)),
      problem,
    ];
  });
}

function headerDialog(ui: ConnectorsUi): void {
  openModal('Add a saved header', (modal) => {
    const label = h('input', { type: 'text', autocomplete: 'off', maxlength: '60', placeholder: 'My CRM' });
    const name = h('input', { type: 'text', autocomplete: 'off', maxlength: '40', placeholder: 'Authorization' });
    name.value = 'Authorization';
    const value = h('input', { type: 'password', autocomplete: 'new-password', maxlength: '1000', placeholder: 'Bearer abc123' });
    const problem = message();
    const save = button('Save', 'btn btn-primary', () => {
      const input = { label: label.value, headerName: name.value, headerValue: value.value };
      const refused = headerProblem(input);
      if (refused) return void (problem.textContent = refused);
      save.disabled = true;
      problem.textContent = '';
      void callCrm(ui.brand, 'addHttpAuth', { label: input.label.trim(), headerName: input.headerName.trim(), headerValue: input.headerValue }).then(async (answer) => {
        value.value = '';
        if (!answer.ok) {
          problem.textContent = reasonOf(answer);
          save.disabled = false;
          return;
        }
        modal.close();
        tab = 'accounts';
        await ui.reload();
      });
    });
    const field = (text: string, control: HTMLElement, hint?: string): HTMLElement => h('label', { class: 'wa-field' }, h('span', { class: 'muted' }, text), control, hint ? h('small', { class: 'muted' }, hint) : null);
    return [
      h('p', { class: 'muted' }, 'A header such as Authorization is sent with every web request that uses it, so your flows can call a service that needs a key.'),
      field('Name', label),
      field('Header name', name),
      field('Header value', value, 'Encrypted before it is saved, and never shown again.'),
      h('div', { class: 'actions' }, save, button('Cancel', 'btn btn-quiet', modal.close)),
      problem,
    ];
  });
}

function renameDialog(ui: ConnectorsUi, id: string, current: string): void {
  openModal('Rename', (modal) => {
    const label = h('input', { type: 'text', autocomplete: 'off', maxlength: '60' });
    label.value = current;
    const problem = message();
    const save = button('Save', 'btn btn-primary', () => {
      if (!label.value.trim()) return void (problem.textContent = 'Give it a name you will recognise.');
      save.disabled = true;
      void callCrm(ui.brand, 'renameConnection', { id, label: label.value.trim() }).then(async (answer) => {
        if (!answer.ok) {
          problem.textContent = reasonOf(answer);
          save.disabled = false;
          return;
        }
        modal.close();
        await ui.reload();
      });
    });
    return [h('label', { class: 'wa-field' }, h('span', { class: 'muted' }, 'Name'), label), h('div', { class: 'actions' }, save, button('Cancel', 'btn btn-quiet', modal.close)), problem];
  });
}

function removeDialog(ui: ConnectorsUi, id: string, label: string): void {
  openModal('Remove this connection', (modal) => {
    const problem = message();
    const yes = button('Remove', 'btn btn-primary', () => {
      yes.disabled = true;
      void callCrm(ui.brand, 'removeConnection', { id }).then(async (answer) => {
        if (!answer.ok) {
          const flows = Array.isArray(answer.body['problems']) ? answer.body['problems'].filter((v): v is string => typeof v === 'string') : [];
          problem.textContent = flows.length ? usedByMessage(flows) : reasonOf(answer);
          yes.disabled = false;
          return;
        }
        modal.close();
        await ui.reload();
      });
    });
    return [h('p', {}, `Remove "${label}"? Flows can no longer use it. The saved secret is deleted.`), h('div', { class: 'actions' }, yes, button('Cancel', 'btn btn-quiet', modal.close)), problem];
  });
}

function appsTab(ui: ConnectorsUi, redraw: () => void): HTMLElement {
  return h(
    'div',
    { class: 'cx-grid' },
    ...cardsOf(ui.data).map((card) => {
      const connect = button(card.id === 'httpAuth' ? 'Add a header' : 'Connect', 'btn btn-primary', () => (card.id === 'googleSheets' ? googleDialog(ui, null) : headerDialog(ui)), undefined, !card.available);
      const setup = button('View setup', 'btn', () => {
        tab = 'accounts';
        redraw();
      });
      return h(
        'div',
        { class: 'panel-card cx-card' },
        h('div', { class: 'cx-head' }, h('span', { class: 'cx-mark', 'aria-hidden': 'true' }, card.mark), h('div', {}, h('h3', {}, card.name), h('small', { class: 'muted' }, `from ${card.vendor}`))),
        h('p', {}, card.blurb),
        card.available ? null : h('p', { class: 'muted' }, card.unavailable),
        h('div', { class: 'cx-foot' }, card.connected > 0 ? setup : connect, card.connected > 0 ? h('span', { class: 'pill state-published' }, `${card.connected} connected`) : null, card.connected > 0 && card.available ? button('Add another', 'btn btn-quiet', () => (card.id === 'googleSheets' ? googleDialog(ui, null) : headerDialog(ui))) : null),
      );
    }),
  );
}

function accountsTab(ui: ConnectorsUi): HTMLElement {
  const rows = accountRows(ui.data.connections);
  if (rows.length === 0) return h('p', { class: 'empty' }, 'Nothing is connected yet. Open Apps & Integrations to add one.');
  return h(
    'table',
    { class: 'cost-table' },
    h('thead', {}, h('tr', {}, ...['Name', 'Type', 'Account', 'Status', ''].map((t) => h('th', {}, t)))),
    h(
      'tbody',
      {},
      ...rows.map((r) =>
        h(
          'tr',
          {},
          h('td', {}, r.label),
          h('td', {}, r.kindLabel),
          h('td', {}, r.account),
          h('td', {}, h('span', { class: `pill ${r.ok ? 'state-published' : 'state-missed'}` }, r.statusLabel)),
          h('td', { class: 'cx-actions' }, button('Rename', 'btn btn-quiet', () => renameDialog(ui, r.id, r.label)), r.canReconnect ? button('Reconnect', 'btn btn-quiet', () => googleDialog(ui, r.id)) : null, button('Remove', 'btn btn-quiet', () => removeDialog(ui, r.id, r.label))),
        ),
      ),
    ),
  );
}

export function connectorsView(ui: ConnectorsUi, redraw: () => void): HTMLElement[] {
  const notice = ui.notice ? NOTICE_TEXT[ui.notice] : null;
  const tabButton = (id: Tab, text: string, count?: number): HTMLElement =>
    button(count === undefined ? text : [text, h('span', { class: 'cx-count' }, String(count))], `cx-tab${tab === id ? ' on' : ''}`, () => {
      tab = id;
      redraw();
    });
  return [
    h('h2', {}, 'Apps & Integrations'),
    notice ? h('p', { class: `banner ${notice.good ? 'banner-ok' : 'banner-warn'}`, role: 'status' }, notice.text) : null,
    h('div', { class: 'cx-tabs', role: 'tablist' }, tabButton('apps', 'Apps & Integrations'), tabButton('accounts', 'Connected Accounts', ui.data.connections.length)),
    tab === 'apps' ? appsTab(ui, redraw) : accountsTab(ui),
  ].filter((el): el is HTMLElement => el !== null);
}
