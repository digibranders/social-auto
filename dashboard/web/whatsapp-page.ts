/**
 * The WhatsApp section: a second menu beside the main one, and one view for each entry. Dashboard, Chat, Settings and Developers are here;
 * Contacts, Templates, Campaigns, Sequences and Flows are in whatsapp-crm-page.ts.
 *
 * Everything is shown for one client at a time, each with its own WhatsApp number; the picker at the top chooses the client, and the choice is
 * kept in the address (#/whatsapp/chat/<client>). Conversations on a number no client owns are under "Other numbers".
 */
import type { WhatsAppConversationView, WhatsAppData, WhatsAppMessageView, WhatsAppQuickReplyView } from '../shared/whatsapp.ts';
import type { CrmData } from '../shared/whatsapp-crm.ts';
import { myName } from './inbox-page.ts';
import { crmSection, eventsCard, isCrmSection } from './whatsapp-crm-page.ts';
import type { ConnectNotice, WhatsAppSection } from './route.ts';
import { button, h, statusMark } from './ui.ts';
import { agoLabel, belongsTo, callbackAddress, captionOf, mediaAddress, deliveryLabel, limitLabel, qualityLabel, sinceLabel, snippetOf, standingLabel, WA_MENU, whoLabel, windowLabel, type ChatTab } from './whatsapp.ts';

/** A change the team makes to a conversation, or to the saved replies. */
export type WhatsAppCommand =
  | { action: 'resolve' | 'reopen'; contact: string; by: string }
  | { action: 'assign'; contact: string; assignee: string | null; by: string }
  | { action: 'saveReply'; title: string; text: string }
  | { action: 'deleteReply'; id: string }
  | { action: 'setNumber'; phoneNumberId: string; wabaId?: string; token?: string }
  | { action: 'removeNumber' };

export interface WhatsAppContext {
  /** Reads one client's data; with `check` the publisher also asks Meta about its number. */
  load(brand: string, check: boolean): Promise<WhatsAppData>;
  /** Sends a free-form reply from the client's number; resolves to an explanation when it could not be sent. */
  send(brand: string, to: string, text: string): Promise<string | null>;
  /** Resolves, reopens or assigns a conversation, changes the saved replies or the client's number; resolves to an explanation when it could not be done. */
  act(brand: string, command: WhatsAppCommand): Promise<string | null>;
  /** Reads one client's contacts, templates, campaigns, sequences and flows. */
  loadCrm(brand: string): Promise<CrmData>;
  /** Changes them or talks to WhatsApp for them; resolves to the facts the server gave back, or to the reason it could not be done. */
  crm(brand: string, action: string, payload: Record<string, unknown>): Promise<Record<string, unknown> | string>;
}

const OTHER = 'unassigned';

interface View {
  /** The client the data below belongs to. */
  brand: string | null;
  data: WhatsAppData | null;
  crm: CrmData | null;
  error: string | null;
  tab: ChatTab;
  selected: string | null;
  draft: string;
  busy: boolean;
  notice: string | null;
  /** Whether the saved replies list is open under the reply box. */
  replies: boolean;
}
const view: View = { brand: null, data: null, crm: null, error: null, tab: 'open', selected: null, draft: '', busy: false, notice: null, replies: false };

const TABS: ReadonlyArray<[ChatTab, string]> = [
  ['open', 'Open'],
  ['mine', 'Mine'],
  ['unassigned', 'Unassigned'],
  ['resolved', 'Resolved'],
];

const initials = (name: string): string => name.replace(/^\+/, '').split(/\s+/).map((p) => p[0] ?? '').join('').slice(0, 2).toUpperCase() || '?';
const avatar = (name: string): HTMLElement => h('span', { class: 'avatar' }, h('span', { class: 'avatar-letter' }, initials(name)));

/** Who is using the dashboard, asked once and kept in this browser (the same name the Inbox uses), so the team sees who did what. */
function askName(): string | null {
  const known = myName();
  if (known) return known;
  const given = window.prompt('Your first name, so your team sees who did what:')?.trim().slice(0, 40);
  if (!given) return null;
  try {
    localStorage.setItem('inbox-name', given);
  } catch {
    /* kept for this visit only */
  }
  return given;
}

/** The WhatsApp glyph (Simple Icons, CC0), filled with WhatsApp's own green by the .wa-logo style. */
const WHATSAPP_GLYPH =
  'M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z';

export const whatsappIcon = (): SVGSVGElement => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'wa-logo');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', WHATSAPP_GLYPH);
  svg.append(path);
  return svg;
};

/** The photo, player or download of a message that carries a file; nothing for words. */
function mediaNode(brand: string, message: WhatsAppMessageView, who: string): HTMLElement | null {
  const media = message.media;
  if (!media || brand === OTHER) return null;
  const address = mediaAddress(brand, message.id);
  if (media.kind === 'file') return h('a', { class: 'wa-media', href: address, download: media.name ?? 'file' }, `Download ${media.name ?? 'file'}`);
  const element =
    media.kind === 'image'
      ? h('img', { class: 'wa-media', src: address, alt: `Photo from ${message.direction === 'out' ? 'you' : who}` })
      : h(media.kind, { class: 'wa-media', src: address, controls: '', preload: media.kind === 'video' ? 'metadata' : 'none' });
  const holder = media.kind === 'image' ? h('a', { href: address, target: '_blank', rel: 'noopener' }, element) : element;
  element.addEventListener('error', () => holder.replaceWith(h('p', { class: 'muted' }, 'This file cannot be shown. WhatsApp keeps files for 7 days.')));
  return holder;
}

/** A client's name as shown: its slug with spaces ("brand-basket" reads "brand basket"). */
const clientLabel = (brand: string): string => (brand === OTHER ? 'Other numbers' : brand.replace(/-/g, ' '));

export function whatsappPage(ctx: WhatsAppContext, section: WhatsAppSection, chosen: string | null, go: (section: WhatsAppSection, brand: string | null) => void, notice: ConnectNotice | null = null): HTMLElement {
  // What was loaded for another client must never show under this one.
  if (chosen !== null && view.brand !== chosen) Object.assign(view, { brand: chosen, data: null, crm: null, error: null, tab: 'open', selected: null, draft: '', notice: null, replies: false });
  // With no client in the address, the first client that has a number is shown (see load).
  const current = (): string => view.brand ?? OTHER;
  const root = h('div', { class: 'wa-layout' });
  const main = h('div', { class: 'wa-main cost-page' });
  const menu = h(
    'nav',
    { class: 'wa-nav', 'aria-label': 'WhatsApp' },
    h('div', { class: 'wa-nav-title' }, whatsappIcon(), 'WhatsApp'),
    ...WA_MENU.map((entry) => button(entry.label, `wa-nav-item${entry.section === section ? ' on' : ''}`, () => go(entry.section, view.brand), entry.label)),
  );
  root.append(menu, main);

  /** The client picker: every client with its conversation count, and the conversations on numbers nobody owns while there are any. */
  const picker = (): HTMLElement | null => {
    const data = view.data;
    if (data === null) return null;
    const select = h(
      'select',
      { 'aria-label': 'Client' },
      ...data.clients.map((c) => {
        const option = h('option', { value: c.brand }, `${clientLabel(c.brand)}${c.phoneNumberId ? '' : ' (no number yet)'}${c.conversations ? ` · ${c.conversations}` : ''}`);
        if (c.brand === current()) option.selected = true;
        return option;
      }),
      ...(data.unassigned > 0 || current() === OTHER ? [Object.assign(h('option', { value: OTHER }, `${clientLabel(OTHER)}${data.unassigned ? ` · ${data.unassigned}` : ''}`), { selected: current() === OTHER })] : []),
    );
    select.addEventListener('change', () => go(section, select.value));
    return h('label', { class: 'wa-client' }, h('span', { class: 'muted' }, 'Client'), select);
  };

  const topBar = (): HTMLElement =>
    h(
      'div',
      { class: 'inbox-top' },
      picker(),
      button('Refresh', 'btn', () => void load(false)),
      button('Check the number with Meta', 'btn', () => void load(true)),
      view.notice ? h('span', { class: 'pill state-published', role: 'status' }, view.notice) : null,
    );

  const banners = (data: WhatsAppData): HTMLElement[] => {
    const list: HTMLElement[] = [];
    if (!data.setup.send) {
      list.push(
        h(
          'p',
          { class: 'banner banner-warn', role: 'status' },
          data.brand === OTHER
            ? 'These conversations are on a number no client owns, and the server has no number of its own to reply from. Give the number to a client under Settings.'
            : `${clientLabel(data.brand)} has no WhatsApp number that can send yet. Add its phone number id and access token under Settings. Until then nothing can be sent for this client.`,
        ),
      );
    }
    if (!data.setup.webhook) {
      list.push(h('p', { class: 'banner banner-warn', role: 'status' }, `Messages cannot arrive yet: set WHATSAPP_WEBHOOK_VERIFY_TOKEN and the app secret on the server, then give Meta this callback address: ${callbackAddress(window.location.origin)}`));
    }
    return list;
  };

  const numberCard = (data: WhatsAppData): HTMLElement => {
    if (data.number) {
      const n = data.number;
      const row = (label: string, value: string): HTMLElement => h('div', { class: 'wa-row' }, h('span', { class: 'muted' }, label), h('span', {}, value));
      return h('div', { class: 'panel-card' }, h('h2', {}, 'This client\'s number'), row('Number', n.displayPhoneNumber ?? 'Not known'), row('Name shown to customers', n.verifiedName ?? 'Not known'), row('Status with Meta', n.status ?? 'Not known'), row('Quality rating', qualityLabel(n.qualityRating)), row('Daily limit from Meta', limitLabel(n.messagingLimit)), row('Business verification', standingLabel(n.businessVerification)), row('Account review', standingLabel(n.accountReview)), row('Phone verification', standingLabel(n.codeVerification)), row('Display name', standingLabel(n.nameStatus)));
    }
    return h(
      'div',
      { class: 'panel-card' },
      h('h2', {}, 'This client\'s number'),
      data.numberError ? h('p', { class: 'banner banner-warn', role: 'alert' }, data.numberError) : h('p', { class: 'muted' }, data.setup.send ? 'Press "Check the number with Meta" to see its name, status and quality rating.' : 'Give this client a number under Settings first.'),
    );
  };

  const leadsCard = (data: WhatsAppData, now: number): HTMLElement =>
    h(
      'div',
      { class: 'panel-card' },
      h('h2', {}, 'Campaign codes'),
      h('p', { class: 'muted' }, 'Add a code such as ref:SPRING1 to the message a QR code or link opens. Each message that arrives with it is counted here by campaign.'),
      data.leads.length === 0
        ? h('p', { class: 'empty' }, 'No message has carried a code yet.')
        : h(
            'table',
            { class: 'cost-table' },
            h('thead', {}, h('tr', {}, ...['Code', 'Messages', 'People', 'First', 'Latest'].map((t) => h('th', {}, t)))),
            h('tbody', {}, ...data.leads.map((l) => h('tr', {}, h('td', {}, l.ref), h('td', {}, String(l.messages)), h('td', {}, String(l.people)), h('td', {}, agoLabel(l.firstAt, now)), h('td', {}, agoLabel(l.lastAt, now))))),
          ),
    );

  /** Dashboard: how far the setup has got, the numbers at a glance, our number and the campaign codes. */
  const dashboardView = (data: WhatsAppData, now: number): HTMLElement[] => {
    const steps: Array<[boolean, string, string]> = [
      [data.setup.send, 'Connect the number', 'This client has a phone number id and an access token that can send.'],
      [data.setup.webhook, 'Let messages arrive', 'The webhook token and app secret are on the server, and Meta has the callback address.'],
      [data.number !== null, 'Check the number with Meta', 'Press the button above to see its name, status and quality rating.'],
    ];
    const done = steps.filter(([ok]) => ok).length;
    const stat = (value: number, label: string): HTMLElement => h('div', { class: 'stat' }, h('b', {}, String(value)), h('span', { class: 'muted' }, label));
    const open = data.conversations.filter((c) => c.status === 'open').length;
    return [
      h(
        'div',
        { class: 'panel-card' },
        h('h2', {}, 'Setup guide'),
        h('p', { class: 'muted' }, `${done} of ${steps.length} done`),
        ...steps.map(([ok, title, why]) => h('div', { class: 'wa-row' }, h('span', { class: 'check-row' }, ok ? statusMark(true) : h('span', { class: 'wa-todo', 'aria-label': 'Not done yet', role: 'img' }), title), h('span', { class: 'muted' }, why))),
      ),
      h('div', { class: 'panel-card' }, h('h2', {}, 'At a glance'), h('div', { class: 'stat-row' }, stat(open, 'Open conversations'), stat(data.conversations.length - open, 'Resolved'), stat(data.messages.length, 'Recent messages'), stat(data.leads.reduce((sum, l) => sum + l.messages, 0), 'With a campaign code'))),
      h(
        'div',
        { class: 'panel-card' },
        h('h2', {}, 'Quick actions'),
        h('div', { class: 'c-row' }, button('Open the chat', 'btn btn-primary', () => go('chat', view.brand)), button('Saved replies and setup', 'btn', () => go('settings', view.brand)), button('Webhook details', 'btn', () => go('developers', view.brand))),
      ),
      numberCard(data),
      leadsCard(data, now),
    ];
  };

  /** Chat: the conversations in four tabs, the thread and the reply box. */
  const chatView = (data: WhatsAppData, now: number): HTMLElement[] => {
    const me = myName();
    const inTab = (c: WhatsAppConversationView): boolean => belongsTo(c, view.tab, me);
    const count = (tab: ChatTab): number => data.conversations.filter((c) => belongsTo(c, tab, me)).length;
    const tabs = h(
      'div',
      { class: 'inbox-filters' },
      ...TABS.filter(([tab]) => tab !== 'mine' || me !== null).map(([tab, label]) =>
        button([label, h('span', { class: 'n' }, String(count(tab)))], `chip${view.tab === tab ? ' chip-on' : ''}`, () => {
          view.tab = tab;
          draw();
        }),
      ),
    );

    const visible = data.conversations.filter(inTab);
    const selected = data.conversations.find((c) => c.contact === view.selected) ?? null;
    const rows =
      visible.length === 0
        ? [h('p', { class: 'in-skeleton' }, data.conversations.length === 0 ? 'No one has written yet. When someone messages the number, the conversation appears here.' : 'Nothing here.')]
        : visible.map((c) => {
            const row = h(
              'button',
              { type: 'button', class: `in-item${c.contact === view.selected ? ' on' : ''}` },
              avatar(whoLabel(c.contact, c.name)),
              h(
                'span',
                { class: 'cell-tight' },
                h('span', { class: 'in-who' }, whoLabel(c.contact, c.name)),
                h('span', { class: `in-snip${c.lastFailed ? ' failed' : ''}` }, snippetOf(c.lastText, c.lastDirection, c.lastFailed)),
                c.assignee ? h('span', { class: 'in-post' }, `With ${c.assignee}`) : null,
              ),
              h('span', { class: 'in-side' }, agoLabel(c.lastAt, now), h('span', { class: `pill ${c.status === 'resolved' ? 'state-published' : c.windowOpen ? 'state-published' : 'state-due'}` }, c.status === 'resolved' ? 'Resolved' : windowLabel(c.windowLeftMs))),
            );
            row.addEventListener('click', () => {
              view.selected = c.contact;
              view.draft = '';
              view.replies = false;
              draw();
            });
            return row;
          });
    const thread = selected ? threadCard(data, selected, now) : h('div', { class: 'panel-card thread' }, h('p', { class: 'in-skeleton' }, 'Pick a conversation to read it and reply.'));
    return [tabs, h('div', { class: 'inbox-grid' }, h('div', { class: 'panel-card inbox-list' }, ...rows), thread)];
  };

  /** The client's number: the phone number id (and token) Meta gave for it, saved on the server. Conversations on numbers nobody owns have no number to set. */
  const numberSettingsCard = (data: WhatsAppData): HTMLElement => {
    if (data.brand === OTHER) {
      return h('div', { class: 'panel-card' }, h('h2', {}, 'Other numbers'), h('p', { class: 'muted' }, 'These are conversations on a number that no client owns yet. To give one to a client, pick the client at the top, then add the number here.'));
    }
    const own = data.clientNumber;
    const field = (label: string, input: HTMLInputElement): HTMLElement => h('label', { class: 'wa-field' }, h('span', { class: 'muted' }, label), input);
    const phoneNumberId = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'For example 123456789012345', 'aria-label': 'Phone number id' });
    phoneNumberId.value = own?.phoneNumberId ?? '';
    const wabaId = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'Optional, needed for templates', 'aria-label': 'Business account id' });
    wabaId.value = own?.wabaId ?? '';
    const token = h('input', { type: 'password', autocomplete: 'off', placeholder: own?.source === 'saved' ? 'Saved. Leave empty to keep it' : 'Leave empty to use the server\'s own token (the test number)', 'aria-label': 'Access token' });
    const source =
      own === null
        ? 'No number yet.'
        : own.source === 'saved'
          ? 'Sends with the access token saved for it.'
          : own.source === 'server'
            ? 'Sends with the server\'s own token (the test number).'
            : 'Has no access token, so it cannot send. Add one below.';
    return h(
      'div',
      { class: 'panel-card' },
      h('h2', {}, `WhatsApp number for ${clientLabel(data.brand)}`),
      h('p', { class: 'muted' }, `One number per client. ${source}`),
      field('Phone number id', phoneNumberId),
      field('Business account id', wabaId),
      field('Access token', token),
      h(
        'div',
        { class: 'c-row' },
        button(own ? 'Save changes' : 'Give this client the number', 'btn btn-primary', () => {
          const id = phoneNumberId.value.trim();
          if (!id) return void window.alert('Enter the phone number id first.');
          const waba = wabaId.value.trim();
          const secret = token.value.trim();
          void run({ action: 'setNumber', phoneNumberId: id, ...(waba ? { wabaId: waba } : {}), ...(secret ? { token: secret } : {}) }, 'Number saved');
        }),
        own
          ? button('Remove the number', 'btn', () => {
              if (window.confirm(`Take the number away from ${clientLabel(data.brand)}? Its conversations stay and move to "Other numbers".`)) void run({ action: 'removeNumber' }, 'Number removed');
            })
          : null,
      ),
    );
  };

  /** Settings: this client's number, what is set up, and the team's saved replies. */
  const settingsView = (data: WhatsAppData): HTMLElement[] => {
    const item = (ok: boolean, title: string, detail: string): HTMLElement => h('div', { class: 'wa-row' }, h('span', { class: 'check-row' }, statusMark(ok), title), h('span', { class: 'muted' }, detail));
    return [
      numberSettingsCard(data),
      numberCard(data),
      h(
        'div',
        { class: 'panel-card' },
        h('h2', {}, 'What is set up'),
        item(data.setup.send, 'Number and access token', 'This client has a number and a token that can send'),
        item(data.setup.webhook, 'Webhook', 'WHATSAPP_WEBHOOK_VERIFY_TOKEN and the app secret, on the server (shared by every client)'),
        item(data.setup.waba, 'Business account id', 'Needed for templates'),
        h('p', { class: 'muted' }, 'Access tokens are kept encrypted on the server and are never shown here.'),
      ),
      h(
        'div',
        { class: 'panel-card' },
        h('h2', {}, `Saved replies for ${clientLabel(data.brand)}`),
        h('p', { class: 'muted' }, 'Shared by the whole team, for this client only. Pick one in the chat to fill the reply box.'),
        data.quickReplies.length === 0 ? h('p', { class: 'empty' }, 'No saved replies yet.') : null,
        ...data.quickReplies.map((r) =>
          h(
            'div',
            { class: 'wa-row' },
            h('span', {}, h('b', {}, r.title), h('br'), h('span', { class: 'muted' }, r.text)),
            button('Delete', 'btn', () => {
              if (window.confirm(`Delete the saved reply "${r.title}" for everyone?`)) void run({ action: 'deleteReply', id: r.id }, 'Saved reply deleted');
            }),
          ),
        ),
        button('Add a saved reply', 'btn', () => {
          const title = window.prompt('A short title for the reply:')?.trim().slice(0, 40);
          if (!title) return;
          const text = window.prompt('The reply itself:')?.trim();
          if (text) void run({ action: 'saveReply', title, text }, 'Saved reply added');
        }),
      ),
    ];
  };

  /** Developers: what Meta needs to reach us. API keys for products come later. */
  const developersView = (data: WhatsAppData): HTMLElement[] => {
    const row = (label: string, value: string): HTMLElement => h('div', { class: 'wa-row' }, h('span', { class: 'muted' }, label), h('span', {}, value));
    return [
      h(
        'div',
        { class: 'panel-card' },
        h('h2', {}, 'Webhook'),
        h('p', { class: 'muted' }, 'Meta posts every incoming message and delivery update here. Enter this address in the Meta app under WhatsApp, Configuration, and subscribe to the "messages" field.'),
        row('Callback address', callbackAddress(window.location.origin)),
        row('Verify token', data.setup.webhook ? 'Set on the server' : 'Not set yet (WHATSAPP_WEBHOOK_VERIFY_TOKEN)'),
        row('Signature', 'Every post is checked with the app secret and refused if it does not match'),
        row('Repeated posts', 'Meta resends a post that was not answered, so each message is kept once by its id'),
      ),
      view.crm && current() !== OTHER ? eventsCard({ data: view.crm, run: crmRun }) : h('div', { class: 'panel-card' }, h('h2', {}, 'Events to another system'), h('p', { class: 'muted' }, current() === OTHER ? 'Pick a client to set this up.' : 'Loading…')),
      h('div', { class: 'panel-card' }, h('h2', {}, 'API keys'), h('p', { class: 'muted' }, 'Keys for other products to send messages and read conversations are not built yet. Events above go the other way: we tell them.')),
    ];
  };

  /** Contacts, templates, campaigns, sequences and flows: the client's customer book. */
  const crmView = (): HTMLElement[] => {
    if (current() === OTHER) return [h('div', { class: 'panel-card' }, h('h2', {}, 'Pick a client'), h('p', { class: 'muted' }, 'Contacts, templates, campaigns, sequences and flows belong to one client. Pick the client at the top.'))];
    const crm = view.crm;
    if (crm === null) return [h('p', { class: 'muted' }, 'Loading…')];
    if (!isCrmSection(section)) return [];
    return crmSection(section, { data: crm, run: crmRun, brand: current(), notice, reload: async () => { await loadCrm(); draw(); } }, draw);
  };

  /** Where the open conversation was scrolled to, so a redraw does not move someone who is reading back. */
  const threadPlace = (): { thread: string | undefined; count: string | undefined; top: number } | null => {
    const body = main.querySelector<HTMLElement>('.th-body');
    return body ? { thread: body.dataset['thread'], count: body.dataset['count'], top: body.scrollTop } : null;
  };
  /** A conversation opens at its newest message, and goes there again when a message is added. */
  const placeThread = (was: ReturnType<typeof threadPlace>): void => {
    const body = main.querySelector<HTMLElement>('.th-body');
    if (body) body.scrollTop = was && was.thread === body.dataset['thread'] && was.count === body.dataset['count'] ? was.top : body.scrollHeight;
  };

  const draw = (): void => {
    const top = topBar();
    const place = threadPlace();
    if (view.error !== null) return void main.replaceChildren(top, h('p', { class: 'banner banner-warn', role: 'alert' }, view.error));
    const data = view.data;
    if (data === null) return void main.replaceChildren(top, h('p', { class: 'muted' }, 'Loading WhatsApp…'));
    const now = Date.now();
    const body = isCrmSection(section) ? crmView() : section === 'dashboard' ? dashboardView(data, now) : section === 'chat' ? chatView(data, now) : section === 'settings' ? settingsView(data) : developersView(data);
    main.replaceChildren(top, ...(section === 'chat' || section === 'dashboard' ? banners(data) : []), ...body);
    placeThread(place);
  };

  const threadCard = (data: WhatsAppData, conversation: WhatsAppConversationView, now: number): HTMLElement => {
    const who = whoLabel(conversation.contact, conversation.name);
    const messages = data.messages.filter((m) => m.contact === conversation.contact);
    const me = myName();

    const people = [...new Set([...(me ? [me] : []), ...data.conversations.flatMap((c) => (c.assignee ? [c.assignee] : []))])];
    const assign = h(
      'select',
      { 'aria-label': 'Assign to' },
      h('option', { value: '' }, 'Not assigned'),
      ...people.map((name) => {
        const option = h('option', { value: name }, name === me ? `${name} (you)` : name);
        if (conversation.assignee === name) option.selected = true;
        return option;
      }),
      h('option', { value: '__new' }, 'Someone else…'),
    );
    assign.addEventListener('change', () => {
      const by = askName();
      if (!by) return void draw();
      let assignee: string | null = assign.value || null;
      if (assign.value === '__new') {
        assignee = window.prompt('Name of the person:')?.trim().slice(0, 40) || null;
        if (!assignee) return void draw();
      }
      void run({ action: 'assign', contact: conversation.contact, assignee, by }, assignee ? `Assigned to ${assignee}` : 'Unassigned');
    });
    const resolved = conversation.status === 'resolved';
    const toggle = button(resolved ? 'Reopen' : 'Mark as resolved', resolved ? 'btn' : 'btn btn-primary', () => {
      const by = askName();
      if (!by) return;
      void run({ action: resolved ? 'reopen' : 'resolve', contact: conversation.contact, by }, resolved ? 'Reopened' : 'Marked as resolved');
    });

    const text = h('textarea', { placeholder: 'Write a reply', 'aria-label': 'Reply', ...(conversation.windowOpen ? {} : { disabled: '' }) });
    text.value = view.draft;
    text.addEventListener('input', () => {
      view.draft = text.value;
    });
    const send = button('Send reply', 'btn btn-primary', () => void reply(conversation, text.value), undefined, !conversation.windowOpen || view.busy);

    const useReply = (r: WhatsAppQuickReplyView): void => {
      view.draft = r.text;
      view.replies = false;
      draw();
    };
    const replies = h(
      'div',
      { class: 'menu' },
      ...data.quickReplies.map((r) => {
        const pick = h('button', { type: 'button' }, r.title, h('small', {}, r.text.slice(0, 60)));
        pick.addEventListener('click', () => useReply(r));
        const remove = button('Delete', 'btn', () => {
          if (window.confirm(`Delete the saved reply "${r.title}" for everyone?`)) void run({ action: 'deleteReply', id: r.id }, 'Saved reply deleted');
        });
        return h('div', { class: 'c-row' }, pick, remove);
      }),
      data.quickReplies.length === 0 ? h('p', { class: 'muted' }, 'No saved replies yet. Write one in the box, then choose "Save this text as a reply".') : null,
      button('Save this text as a reply', 'btn', () => {
        const body = view.draft.trim();
        if (!body) return void window.alert('Write the reply in the box first.');
        const title = window.prompt('A short title for this reply (shown in the list):')?.trim().slice(0, 40);
        if (title) void run({ action: 'saveReply', title, text: body }, 'Saved reply added');
      }),
    );

    return h(
      'div',
      { class: 'panel-card thread' },
      h(
        'div',
        { class: 'th-head' },
        avatar(who),
        h('div', {}, h('h2', {}, who), h('span', { class: 'muted' }, `+${conversation.contact} · reply window: ${windowLabel(conversation.windowLeftMs)}`)),
        h('div', { class: 'acts' }, assign, toggle),
      ),
      h(
        'div',
        { class: 'th-body', 'data-thread': conversation.contact, 'data-count': String(messages.length) },
        ...messages.map((m) =>
          h(
            'div',
            { class: `msg${m.direction === 'out' ? ' mine' : ''}${m.status === 'failed' ? ' failed' : ''}` },
            avatar(m.direction === 'out' ? 'You' : who),
            h('div', { class: 'bubble' }, h('div', { class: 'by' }, m.direction === 'out' ? 'You' : who, h('span', {}, sinceLabel(m.at, now))), mediaNode(data.brand, m, who), captionOf(m) && !(m.media?.kind === 'file' && captionOf(m) === m.media.name) ? h('p', {}, captionOf(m)) : null, deliveryLabel(m) ? h('small', { class: 'muted' }, deliveryLabel(m)) : null),
          ),
        ),
      ),
      h(
        'div',
        { class: 'composer' },
        text,
        view.replies ? replies : null,
        h(
          'div',
          { class: 'c-row' },
          button('Saved replies', 'btn', () => {
            view.replies = !view.replies;
            draw();
          }),
          h('span', { class: 'muted' }, conversation.windowOpen ? 'Sent on WhatsApp from our number.' : 'WhatsApp allows a free-form reply only for 24 hours after the customer writes. Ask them to message first, or use an approved template.'),
          h('span', { class: 'sp' }),
          send,
        ),
      ),
    );
  };

  /** Runs a change the team makes, tells them what happened, and reads the screen's data again. */
  const run = async (command: WhatsAppCommand, done: string): Promise<void> => {
    if (view.busy) return;
    view.busy = true;
    const problem = await ctx.act(current(), command);
    view.busy = false;
    if (problem) {
      window.alert(problem);
    } else {
      view.notice = done;
      window.setTimeout(() => {
        view.notice = null;
        draw();
      }, 3000);
      await load(false);
    }
    draw();
  };

  /** Runs a change to the client's customer book, tells the team what happened, and reads it again. */
  const crmRun = async (action: string, payload: Record<string, unknown>, done: string): Promise<Record<string, unknown> | null> => {
    if (view.busy) return null;
    view.busy = true;
    const answer = await ctx.crm(current(), action, payload);
    view.busy = false;
    if (typeof answer === 'string') {
      window.alert(answer);
      draw();
      return null;
    }
    view.notice = done;
    window.setTimeout(() => {
      view.notice = null;
      draw();
    }, 3000);
    await loadCrm();
    draw();
    return answer;
  };

  const loadCrm = async (): Promise<void> => {
    if (!(isCrmSection(section) || section === 'developers') || current() === OTHER) return;
    try {
      view.crm = await ctx.loadCrm(current());
    } catch (error) {
      view.error = error instanceof Error ? error.message : 'WhatsApp could not be loaded.';
    }
  };

  const reply = async (conversation: WhatsAppConversationView, body: string): Promise<void> => {
    const text = body.trim();
    if (view.busy) return;
    if (!text) {
      window.alert('Write something first.');
      return;
    }
    if (!window.confirm(`This sends your reply to ${whoLabel(conversation.contact, conversation.name)} on WhatsApp now. Send it?`)) return;
    view.busy = true;
    draw();
    const problem = await ctx.send(current(), conversation.contact, text);
    view.busy = false;
    if (problem) {
      window.alert(problem);
    } else {
      view.draft = '';
      view.notice = 'Reply sent';
      window.setTimeout(() => {
        view.notice = null;
        draw();
      }, 3000);
      await load(false);
    }
    draw();
  };

  const load = async (check: boolean): Promise<void> => {
    view.error = null;
    try {
      const loaded = await ctx.load(current(), check);
      // With no client in the address yet, the first client that has a number is shown; the change of address draws the page again.
      if (view.brand === null) {
        const first = loaded.clients.find((c) => c.phoneNumberId !== null)?.brand;
        if (first !== undefined) return void go(section, first);
        view.brand = OTHER;
      }
      // What Meta said about the number is only asked for on request, so a plain refresh keeps the last answer on screen.
      view.data = !check && loaded.number === null && view.data?.number ? { ...loaded, number: view.data.number } : loaded;
      if (view.selected && !view.data.conversations.some((c) => c.contact === view.selected)) view.selected = null;
    } catch (error) {
      view.error = error instanceof Error ? error.message : 'WhatsApp could not be loaded.';
    }
    await loadCrm();
    draw();
  };

  draw();
  void load(false);
  return root;
}
