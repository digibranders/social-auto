import type { AdAccountState, AdsStatusData } from '../shared/status.ts';
import type { ClientSummary } from './clients.ts';
import { clientOption, dropdown } from './dropdown.ts';
import { button, h, statusMark } from './ui.ts';

/** The choice of Facebook account when connecting: like the one used for posting, another, or it does not matter. */
export type AdsMode = 'same' | 'different' | 'any';

/** What the Paid ads card needs from the page. */
export interface AdsContext {
  /** Sends the signed-in person to Facebook to approve ads access for the client. */
  connectAds(brand: string, mode: AdsMode): void;
  /** Saves a choice (ad account, Page, WhatsApp confirmation); resolves to an explanation when it could not be saved. */
  chooseAds(client: ClientSummary, choice: { adAccountId?: string; pageId?: string; whatsappConfirmed?: boolean }): Promise<string | null>;
  /** Deletes the saved ads login for the client, after asking. */
  disconnectAds(client: ClientSummary): void;
}

const STATE_WORDS: Record<AdAccountState, string> = {
  active: 'Active',
  disabled: 'Disabled by Meta',
  unsettled: 'Payment problem',
  'in-review': 'Under review by Meta',
  closed: 'Closed',
  other: 'Not active',
};

/** How the ads login relates to the Facebook connected for posting right now, in plain words. */
export function relationSentence(posting: AdsStatusData['posting']): string {
  switch (posting) {
    case 'same':
      return 'The same Facebook account as posting.';
    case 'different':
      return 'A different Facebook account from posting.';
    case 'unknown':
      return 'Posting was connected before we recorded which account it used, so we cannot compare.';
    case 'none':
      return 'Facebook is not connected for posting yet.';
  }
}

/** The date the saved login should be renewed by, e.g. "30 Jan 2027". */
export const renewBy = (iso: string): string => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

/** The Facebook Page connected for posting (null when there is none), named for the buttons. */
export function postingPage(client: ClientSummary): string | null {
  return client.channels.find((c) => c.platform === 'facebook')?.account ?? null;
}

function row(label: string, ...content: Array<Node | string | null>): HTMLElement {
  return h('div', { class: 'field' }, h('span', { class: 'field-label' }, label), h('div', { class: 'ads-value' }, ...content));
}

function connectChoices(client: ClientSummary, ctx: AdsContext, again: boolean): HTMLElement {
  const page = postingPage(client);
  if (page === null) {
    return h(
      'div',
      { class: 'ads-actions' },
      button(again ? 'Reconnect paid ads' : 'Connect paid ads', 'btn btn-primary', () => ctx.connectAds(client.brand, 'any')),
      h('p', { class: 'muted' }, 'Facebook is not connected for posting yet. You can connect it afterwards, with the same Facebook account or a different one.'),
    );
  }
  return h(
    'div',
    { class: 'ads-actions' },
    h('p', { class: 'muted' }, `Facebook is already connected for posting (${page}). Which Facebook account should the ads use?`),
    h(
      'div',
      { class: 'ads-choice' },
      h('div', {}, button('Use the same Facebook account', 'btn btn-primary', () => ctx.connectAds(client.brand, 'same')), h('p', { class: 'muted small' }, 'Log in with the account you used for posting. Refused if it is another one.')),
      h('div', {}, button('Use a different Facebook account', 'btn', () => ctx.connectAds(client.brand, 'different')), h('p', { class: 'muted small' }, 'For example the person who owns the ad account. Facebook asks for a fresh login.')),
    ),
  );
}

/** The Paid ads card on a client's page: connect ad accounts the client approved, and see whether they can run ads. Nothing here creates a campaign or spends money. */
export function adsCard(client: ClientSummary, ctx: AdsContext): HTMLElement {
  const ads = client.ads;
  const head = h('div', { class: 'card-head' }, h('h2', {}, 'Paid ads'), h('span', { class: ads ? 'muted' : 'muted' }, ads ? 'Connected' : 'Not connected'));
  if (!ads) {
    return h(
      'div',
      { class: 'panel-card ads-card' },
      head,
      h('p', { class: 'muted' }, 'Connect the client\'s Meta ad account and Page so ads can be made for them here. Connecting only reads the account: nothing is created and no money is spent.'),
      connectChoices(client, ctx, false),
    );
  }

  const message = h('p', { class: 'form-message', role: 'status' });
  const save = (choice: Parameters<AdsContext['chooseAds']>[1]): void => {
    message.textContent = 'Saving…';
    message.classList.remove('is-error');
    void ctx.chooseAds(client, choice).then((problem) => {
      if (!problem) return;
      message.textContent = problem;
      message.classList.add('is-error');
    });
  };

  const accountPicker = ads.adAccounts.length > 1
    ? dropdown(ads.adAccounts.map((a) => ({ value: a.id, label: `${a.name} (${a.id.replace('act_', '')})` })), ads.adAccountId, 'Ad account')
    : null;
  accountPicker?.addEventListener('change', () => save({ adAccountId: accountPicker.value }));
  const pagePicker = ads.pages.length > 1 ? dropdown(ads.pages.map((p) => clientOption(p.id, p.name)), ads.pageId, 'Page') : null;
  pagePicker?.addEventListener('change', () => save({ pageId: pagePicker.value }));

  const payment = ads.hasPaymentMethod === true ? 'A payment method is on the account.' : ads.hasPaymentMethod === false ? 'No payment method on the account yet. Ads cannot run until the client adds one.' : 'Meta did not say whether a payment method is set.';
  const whatsapp = h('input', { type: 'checkbox', id: `wa-${client.brand}` });
  whatsapp.checked = ads.whatsappConfirmed;
  whatsapp.addEventListener('change', () => save({ whatsappConfirmed: whatsapp.checked }));

  return h(
    'div',
    { class: 'panel-card ads-card' },
    head,
    row('Ad account', accountPicker ?? `${ads.adAccountName} (${ads.adAccountId.replace('act_', '')})`, ' ', h('span', { class: ads.ok ? 'muted' : 'bad-text' }, statusMark(ads.ok), ` ${STATE_WORDS[ads.adAccountState]}`)),
    ads.error ? h('p', { class: 'bad-text' }, ads.error) : null,
    row('Payment', h('span', { class: ads.hasPaymentMethod === false ? 'bad-text' : 'muted' }, payment)),
    row('Facebook Page for the ads', pagePicker ?? ads.pageName),
    row('WhatsApp number', h('label', { class: 'check-row', for: `wa-${client.brand}` }, whatsapp, h('span', {}, 'I linked the WhatsApp number to this Page'))),
    row('Facebook login', `${ads.facebookUser}. ${relationSentence(ads.posting)}`),
    h('p', { class: 'muted small' }, `The saved login should be renewed by about ${renewBy(ads.tokenExpiresAt)} (Meta does not give an exact date).`),
    message,
    connectChoices(client, ctx, true),
    h('div', { class: 'actions' }, button('Disconnect paid ads', 'btn btn-quiet btn-danger', () => ctx.disconnectAds(client))),
  );
}
