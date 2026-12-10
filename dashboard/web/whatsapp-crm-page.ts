/**
 * The WhatsApp sections that work on a client's customer book: Contacts, Templates, Campaigns, Sequences and Flows. Each is a few cards of
 * plain forms and lists; nothing is sent to a customer without a confirmation, and every change goes through `ui.run`.
 */
import type { CrmContact, CrmData, CrmTemplate, OptIn } from '../shared/whatsapp-crm.ts';
import { MAX_SEQUENCE_STEPS } from '../shared/whatsapp-crm.ts';
import { connectorsView } from './connectors-page.ts';
import { flowGraphList } from './flow-list.ts';
import type { ConnectNotice } from './route.ts';
import { button, h } from './ui.ts';
import { campaignCounts } from './whatsapp.ts';

export type CrmSection = 'contacts' | 'templates' | 'campaigns' | 'sequences' | 'flows' | 'links' | 'connectors';
export const CRM_SECTIONS: readonly CrmSection[] = ['contacts', 'templates', 'campaigns', 'sequences', 'flows', 'links', 'connectors'];
export const isCrmSection = (value: string): value is CrmSection => (CRM_SECTIONS as readonly string[]).includes(value);

export interface CrmUi {
  data: CrmData;
  /** Runs an action for the client and shows `done` when it worked; resolves to the facts the publisher gave back, or null when it failed (the reason was shown). */
  run(action: string, payload: Record<string, unknown>, done: string): Promise<Record<string, unknown> | null>;
  /** The client the data belongs to, what the Google page told the person on the way back, and a way to read the book again (the Connectors section). */
  brand?: string;
  notice?: ConnectNotice | null;
  reload?: () => Promise<void>;
}

const OPT_LABEL: Record<OptIn, string> = { yes: 'Agreed', no: 'Declined', unknown: 'Not recorded' };
const stoppedOn = (at: string): string => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const STATUS_LABEL: Record<CrmTemplate['status'], string> = { draft: 'Draft', pending: 'Waiting for Meta', approved: 'Approved', rejected: 'Rejected', paused: 'Paused by Meta' };
const STATUS_CLASS: Record<CrmTemplate['status'], string> = { draft: 'state-due', pending: 'state-due', approved: 'state-published', rejected: 'state-failed', paused: 'state-failed' };

const field = (label: string, input: HTMLElement, hint?: string): HTMLElement => h('label', { class: 'wa-field' }, h('span', { class: 'muted' }, label), input, hint ? h('small', { class: 'muted' }, hint) : null);
const input = (placeholder = '', value = ''): HTMLInputElement => {
  const el = h('input', { type: 'text', autocomplete: 'off', placeholder });
  el.value = value;
  return el;
};
const area = (placeholder: string, rows = 4): HTMLTextAreaElement => h('textarea', { placeholder, rows: String(rows) });
const select = (options: ReadonlyArray<[string, string]>, current = ''): HTMLSelectElement => {
  const el = h('select', {}, ...options.map(([value, label]) => h('option', { value }, label)));
  // A current value that is not among the options leaves the first option chosen (setting it would leave nothing chosen).
  if (options.some(([value]) => value === current)) el.value = current;
  return el;
};
const groupOptions = (data: CrmData, empty: string): Array<[string, string]> => [['', empty], ...data.groups.map((g): [string, string] => [g, g])];
const lines = (value: string): string[] => value.split('\n').map((l) => l.trim()).filter(Boolean);
const card = (title: string, ...children: Array<HTMLElement | null>): HTMLElement => h('div', { class: 'panel-card' }, h('h2', {}, title), ...children);
const empty = (text: string): HTMLElement => h('p', { class: 'empty' }, text);
const table = (heads: string[], rows: HTMLElement[][]): HTMLElement =>
  h('table', { class: 'cost-table' }, h('thead', {}, h('tr', {}, ...heads.map((t) => h('th', {}, t)))), h('tbody', {}, ...rows.map((cells) => h('tr', {}, ...cells.map((c) => h('td', {}, c))))));
const text = (value: string): HTMLElement => h('span', {}, value);
const confirmed = (question: string, then: () => void): void => {
  if (window.confirm(question)) then();
};

/** Contacts: add one, import many, groups, and each person's agreement to receive messages. */
function contactsView(ui: CrmUi): HTMLElement[] {
  const { data } = ui;
  const phone = input('919800000001 (with the country code)');
  const name = input('Name (optional)');
  const group = select(groupOptions(data, 'No group'));
  const optIn = select([['unknown', 'Agreement not recorded'], ['yes', 'Agreed to receive messages'], ['no', 'Declined']]);
  const add = card(
    'Add a contact',
    field('Phone number', phone),
    field('Name', name),
    field('Group', group),
    field('Agreement', optIn, 'Marketing messages go only to people who agreed. Record it only if they really did, such as by a form or by replying.'),
    button('Add contact', 'btn btn-primary', () => void ui.run('addContact', { phone: phone.value, name: name.value, groups: group.value ? [group.value] : [], optIn: optIn.value }, 'Contact added')),
  );

  const pasted = area('One contact per line:\n919800000001, Asha\n919800000002, Ravi', 5);
  const importGroup = select(groupOptions(data, 'No group'));
  const file = h('input', { type: 'file', accept: '.csv,.txt,text/csv,text/plain', 'aria-label': 'Choose a file' });
  file.addEventListener('change', () => {
    const chosen = file.files?.[0];
    if (!chosen) return;
    if (chosen.size > 400_000) return void window.alert('That file is too large. Split it into parts of up to about 5000 contacts.');
    void chosen.text().then((content) => {
      pasted.value = content;
    });
  });
  const importAgreed = h('input', { type: 'checkbox' });
  const imported = card(
    'Import contacts',
    field('Or choose a CSV file', file, 'The first column is the number, the second the name. It fills the box below so you can check it before importing.'),
    field('Contacts', pasted, 'The number, then the name. Commas, semicolons or tabs all work.'),
    field('Add them to the group', importGroup),
    h('label', { class: 'check-row' }, importAgreed, ' These people agreed to receive messages from this business'),
    button('Import', 'btn btn-primary', () => void ui.run('importContacts', { text: pasted.value, group: importGroup.value || undefined, optIn: importAgreed.checked ? 'yes' : 'unknown' }, 'Contacts imported').then((r) => { if (r) window.alert(`${String(r['added'] ?? 0)} added, ${String(r['skipped'] ?? 0)} skipped (not a valid number).`); })),
  );

  const groupName = input('New group, such as VIP');
  const groups = card(
    'Groups',
    data.groups.length === 0 ? empty('No groups yet.') : h('div', { class: 'c-row' }, ...data.groups.map((g) => h('span', { class: 'chip' }, `${g} · ${data.contacts.filter((c) => c.groups.includes(g)).length}`, button('×', 'btn', () => confirmed(`Delete the group "${g}"? The contacts stay.`, () => void ui.run('deleteGroup', { name: g }, 'Group deleted')), `Delete ${g}`)))),
    h('div', { class: 'c-row' }, groupName, button('Add group', 'btn', () => void ui.run('addGroup', { name: groupName.value }, 'Group added'))),
  );

  const agreement = (c: CrmContact): HTMLElement => {
    if (c.stoppedAt !== null) return h('span', { class: 'chip state-failed', title: 'Only this person can undo it, by sending START.' }, `Sent STOP on ${stoppedOn(c.stoppedAt)}`);
    const agreed = select([['unknown', OPT_LABEL.unknown], ['yes', OPT_LABEL.yes], ['no', OPT_LABEL.no]], c.optIn);
    agreed.addEventListener('change', () => void ui.run('setContact', { id: c.id, optIn: agreed.value }, 'Saved'));
    return agreed;
  };
  const rows = data.contacts.map((c) => {
    return [text(c.name ?? '—'), text(`+${c.phone}`), text(c.groups.join(', ') || '—'), agreement(c), button('Delete', 'btn', () => confirmed(`Delete ${c.name ?? `+${c.phone}`}?`, () => void ui.run('deleteContact', { id: c.id }, 'Contact deleted')))];
  });
  const list = card(`Contacts (${data.contacts.length})`, rows.length === 0 ? empty('No contacts yet. People who write to the number are added here by themselves.') : table(['Name', 'Number', 'Groups', 'Agreed to messages', ''], rows));
  return [add, imported, groups, list];
}

/** A template that can go out from here: approved by Meta and needing nothing we cannot fill in. */
const sendable = (t: CrmTemplate): boolean => t.status === 'approved' && t.unsendable === null;

/** Templates: the messages WhatsApp lets a business start with. Meta must approve each one. */
function templatesView(ui: CrmUi): HTMLElement[] {
  const { data } = ui;
  const name = input('spring_offer');
  const category = select([['MARKETING', 'Marketing (offers, news)'], ['UTILITY', 'Utility (orders, bookings)']]);
  const body = area('Hi {{1}}, our spring offer ends {{2}}. Reply YES to claim it.', 4);
  const examples = input('Examples for {{1}}, {{2}}, separated by commas', '');
  const footer = input('Optional small grey line, such as Reply STOP to opt out');
  const buttons = input('Optional buttons, separated by commas (up to 3), such as Yes, No');
  const create = card(
    'New template',
    h('p', { class: 'muted' }, 'A template is sent to Meta for review, which usually takes minutes to a day. Only approved templates can be sent.'),
    field('Name', name, 'Lower-case letters, numbers and underscores.'),
    field('Kind', category),
    field('Message', body, 'Use {{1}}, {{2}} for the parts that change, numbered in order.'),
    field('Examples for the variables', examples, 'Meta asks for a sample of each variable. In the same order, separated by commas.'),
    field('Footer', footer),
    field('Quick-reply buttons', buttons, 'A person who taps one writes its words, which can start a flow.'),
    button('Save as draft', 'btn btn-primary', () => void ui.run('createTemplate', { name: name.value, category: category.value, body: body.value, examples: examples.value.split(',').map((e) => e.trim()).filter(Boolean), footer: footer.value, buttons: buttons.value.split(',').map((b) => b.trim()).filter(Boolean) }, 'Template saved')),
  );
  const rows = data.templates.map((t) => [
    h('span', {}, h('b', {}, t.name), h('br'), h('span', { class: 'muted' }, `${t.language} · ${t.category === 'UTILITY' ? 'Utility' : 'Marketing'}`)),
    h('span', {}, t.body, t.footer ? h('small', { class: 'muted' }, ` — ${t.footer}`) : null, t.buttons.length ? h('small', { class: 'muted' }, ` [${t.buttons.join('] [')}]`) : null),
    h('span', {}, h('span', { class: `pill ${STATUS_CLASS[t.status]}` }, STATUS_LABEL[t.status]), t.rejectedReason ? h('small', { class: 'muted' }, ` ${t.rejectedReason}`) : null, t.unsendable ? h('small', { class: 'muted' }, ` Cannot be sent from here. ${t.unsendable}`) : null),
    h(
      'span',
      { class: 'c-row' },
      t.status === 'draft' || t.status === 'rejected' ? button('Send to Meta', 'btn btn-primary', () => confirmed(`Send "${t.name}" to Meta for review? It cannot be edited after.`, () => void ui.run('submitTemplate', { id: t.id }, 'Sent to Meta for review'))) : null,
      button('Delete', 'btn', () => confirmed(`Delete the template "${t.name}"?`, () => void ui.run('deleteTemplate', { id: t.id }, 'Template deleted'))),
    ),
  ]);
  const list = card(
    `Templates (${data.templates.length})`,
    data.setup.waba ? null : h('p', { class: 'banner banner-warn', role: 'status' }, 'This client\'s business account id is not set (Settings), so templates cannot be sent to Meta yet.'),
    h('div', { class: 'c-row' }, button('Get from Meta', 'btn', () => void ui.run('syncTemplates', {}, 'Checked with Meta').then((r) => { if (r) window.alert(`${String(r['changed'] ?? 0)} template(s) changed, ${String(r['added'] ?? 0)} added.`); }))),
    rows.length === 0 ? empty('No templates yet.') : table(['Name', 'Message', 'Status', ''], rows),
  );
  return [create, list];
}

/** Campaigns: one approved template sent to a group of people who agreed. */
function campaignsView(ui: CrmUi): HTMLElement[] {
  const { data } = ui;
  const approved = data.templates.filter(sendable);
  const name = input('Spring offer');
  const template = select(approved.map((t): [string, string] => [t.id, `${t.name} (${t.language})`]));
  const group = select(groupOptions(data, 'Everyone who agreed'));
  const when = h('input', { type: 'datetime-local', 'aria-label': 'Send at' });
  const params = area('One value per variable, in order.\nUse {name} for the contact\'s first name.\nFor "Hi {{1}}, ends {{2}}":\n{name}\nFriday', 4);
  const create = card(
    'New campaign',
    approved.length === 0 ? h('p', { class: 'banner banner-warn', role: 'status' }, 'No template is approved yet. Create one under Templates and wait for Meta.') : null,
    data.usage.cap > 0
      ? h('p', { class: data.usage.sentToday >= data.usage.cap ? 'banner banner-warn' : 'muted', role: 'status' }, `Sent today: ${data.usage.sentToday} of ${data.usage.cap}. The daily limit protects the number from being restricted by Meta; a campaign that reaches it carries on the next day.`)
      : null,
    field('Name', name),
    field('Template', template),
    field('Send to', group),
    field('Values for the variables', params),
    field('Send at (optional)', when, 'Leave empty to send it yourself with "Send now". A scheduled campaign is sent by the server timer at or soon after this time, in your browser\'s time zone.'),
    button('Create campaign', 'btn btn-primary', () => void ui.run('createCampaign', { name: name.value, templateId: template.value, group: group.value || undefined, params: lines(params.value), scheduledAt: when.value ? new Date(when.value).toISOString() : undefined }, 'Campaign created'), undefined, approved.length === 0),
  );
  const rows = [...data.campaigns].reverse().map((c) => {
    const tpl = data.templates.find((t) => t.id === c.templateId);
    return [
      h('span', {}, h('b', {}, c.name), h('br'), h('span', { class: 'muted' }, `${tpl?.name ?? 'template removed'} → ${c.group ?? 'everyone who agreed'}`)),
      h('span', { class: `pill ${c.status === 'done' ? 'state-published' : 'state-due'}` }, c.status === 'done' ? 'Sent' : c.status === 'sending' ? 'Partly sent' : c.scheduledAt ? `Scheduled ${new Date(c.scheduledAt).toLocaleString()}` : 'Not sent'),
      text(campaignCounts(c)),
      h(
        'span',
        { class: 'c-row' },
        c.status === 'done' ? null : button(c.status === 'sending' ? 'Send the next batch' : 'Send now', 'btn btn-primary', () => confirmed(`Send "${c.name}" now? It goes to real people on WhatsApp.`, () => void ui.run('sendCampaign', { id: c.id }, 'Sent').then((r) => { if (r) window.alert(`${String(r['sent'] ?? 0)} sent, ${String(r['failed'] ?? 0)} failed${Number(r['remaining'] ?? 0) > 0 ? `. ${String(r['remaining'])} more are waiting: send again for the next batch.` : '.'}`); }))),
        button('Delete', 'btn', () => confirmed(`Delete the campaign "${c.name}"?`, () => void ui.run('deleteCampaign', { id: c.id }, 'Campaign deleted'))),
      ),
    ];
  });
  return [create, card(`Campaigns (${data.campaigns.length})`, h('p', { class: 'muted' }, 'Skipped means the person has not agreed to receive messages. Delivered and read come from Meta\'s updates. A big group is sent in batches of 100.'), rows.length === 0 ? empty('No campaigns yet.') : table(['Campaign', 'State', 'Result', ''], rows))];
}

interface StepDraft {
  delay: string;
  template: string;
  params: string;
}
let stepDrafts: StepDraft[] = [{ delay: '0', template: '', params: '' }];

/** Sequences: follow-up messages that go out by themselves, a set time after someone joins a group. */
function sequencesView(ui: CrmUi, redraw: () => void): HTMLElement[] {
  const { data } = ui;
  const approved = data.templates.filter(sendable);
  const name = input('Welcome series');
  const group = select(data.groups.map((g): [string, string] => [g, g]));
  const stepRows = stepDrafts.map((step, index) => {
    const delay = input('0', step.delay);
    delay.addEventListener('input', () => { step.delay = delay.value; });
    const template = select(approved.map((t): [string, string] => [t.id, t.name]), step.template || approved[0]?.id || '');
    template.addEventListener('change', () => { step.template = template.value; });
    step.template = template.value;
    const params = input('Values, separated by commas ({name} is the first name)', step.params);
    params.addEventListener('input', () => { step.params = params.value; });
    return h('div', { class: 'panel-card' }, h('b', {}, `Step ${index + 1}`), field(index === 0 ? 'Hours after joining the group' : 'Hours after the previous step', delay), field('Template', template), field('Values for the variables', params), stepDrafts.length > 1 ? button('Remove step', 'btn', () => { stepDrafts = stepDrafts.filter((s) => s !== step); redraw(); }) : null);
  });
  const create = card(
    'New sequence',
    h('p', { class: 'muted' }, 'Everyone who agreed to messages and is in the group gets the steps one after another. It stays off until you turn it on.'),
    approved.length === 0 ? h('p', { class: 'banner banner-warn', role: 'status' }, 'No template is approved yet, so there is nothing to send.') : null,
    data.groups.length === 0 ? h('p', { class: 'banner banner-warn', role: 'status' }, 'Make a group first under Contacts.') : null,
    field('Name', name),
    field('For people in the group', group),
    ...stepRows,
    h('div', { class: 'c-row' },
      stepDrafts.length < MAX_SEQUENCE_STEPS ? button('Add a step', 'btn', () => { stepDrafts = [...stepDrafts, { delay: '24', template: '', params: '' }]; redraw(); }) : null,
      button('Create sequence', 'btn btn-primary', () => void ui.run('createSequence', { name: name.value, group: group.value, steps: stepDrafts.map((s) => ({ delayHours: Number(s.delay), templateId: s.template, params: s.params.split(',').map((p) => p.trim()).filter(Boolean) })) }, 'Sequence created').then((r) => { if (r) { stepDrafts = [{ delay: '0', template: '', params: '' }]; redraw(); } }), undefined, approved.length === 0 || data.groups.length === 0)),
  );
  const rows = data.sequences.map((s) => [
    h('span', {}, h('b', {}, s.name), h('br'), h('span', { class: 'muted' }, `${s.steps.length} step(s) for the group ${s.group}`)),
    h('span', { class: `pill ${s.enabled ? 'state-published' : 'state-due'}` }, s.enabled ? 'On' : 'Off'),
    text(`${s.waiting} in progress · ${s.finished} finished`),
    h('span', { class: 'c-row' },
      button(s.enabled ? 'Turn off' : 'Turn on', s.enabled ? 'btn' : 'btn btn-primary', () => (s.enabled ? void ui.run('setSequenceEnabled', { id: s.id, enabled: false }, 'Turned off') : confirmed(`Turn on "${s.name}"? Everyone who agreed in the group ${s.group} starts receiving it.`, () => void ui.run('setSequenceEnabled', { id: s.id, enabled: true }, 'Turned on')))),
      button('Delete', 'btn', () => confirmed(`Delete the sequence "${s.name}"?`, () => void ui.run('deleteSequence', { id: s.id }, 'Sequence deleted')))),
  ]);
  return [create, card(`Sequences (${data.sequences.length})`, h('p', { class: 'muted' }, 'Steps are sent by a timer on the server every 15 minutes, so a step goes out up to 15 minutes after it is due.'), rows.length === 0 ? empty('No sequences yet.') : table(['Sequence', 'State', 'People', ''], rows))];
}

/** Flows: when a message contains a keyword, reply by itself (and put the person in a group). */
function flowsView(ui: CrmUi): HTMLElement[] {
  const { data } = ui;
  const name = input('Price question');
  const keywords = input('price, cost, rates');
  const reply = area('Plans start at 999 a month. Reply BOOK to talk to us.', 3);
  const buttons = input('Optional buttons, separated by commas (up to 3), such as Book a call, Pricing');
  const group = select(groupOptions(data, 'Do not add to a group'));
  const create = card(
    'New flow',
    h('p', { class: 'muted' }, 'When someone writes a message with one of the keywords, this reply is sent at once. It stays off until you turn it on.'),
    field('Name', name),
    field('Keywords', keywords, 'Whole words, not case sensitive, separated by commas.'),
    field('Reply', reply),
    field('Buttons', buttons, 'Each button is shown under the reply. When someone taps one, its words arrive as a message, so another flow with that keyword can answer it: that is how a conversation is chained.'),
    field('Add the person to', group),
    button('Create flow', 'btn btn-primary', () => void ui.run('createFlow', { name: name.value, keywords: keywords.value, reply: reply.value, buttons: buttons.value.split(',').map((b) => b.trim()).filter(Boolean), addToGroup: group.value || undefined }, 'Flow created')),
  );
  const rows = data.flows.map((f) => [
    h('span', {}, h('b', {}, f.name), h('br'), h('span', { class: 'muted' }, `Keywords: ${f.keywords.join(', ')}`)),
    h('span', {}, f.reply, f.buttons.length ? h('small', { class: 'muted' }, ` [${f.buttons.join('] [')}]`) : null),
    h('span', { class: `pill ${f.enabled ? 'state-published' : 'state-due'}` }, f.enabled ? 'On' : 'Off'),
    h('span', { class: 'c-row' },
      button(f.enabled ? 'Turn off' : 'Turn on', f.enabled ? 'btn' : 'btn btn-primary', () => (f.enabled ? void ui.run('setFlowEnabled', { id: f.id, enabled: false }, 'Turned off') : confirmed(`Turn on "${f.name}"? It replies to real people on WhatsApp.`, () => void ui.run('setFlowEnabled', { id: f.id, enabled: true }, 'Turned on')))),
      button('Delete', 'btn', () => confirmed(`Delete the flow "${f.name}"?`, () => void ui.run('deleteFlow', { id: f.id }, 'Flow deleted')))),
  ]);
  return [
    flowGraphList(ui),
    create,
    card(`Flows (${data.flows.length})`, h('p', { class: 'muted' }, 'A reply goes out only while publishing is switched on for the server. The first flow that matches answers.'), rows.length === 0 ? empty('No flows yet.') : table(['Flow', 'Reply', 'State', ''], rows)),
    defaultReplyCard(ui, 'welcome', 'Welcome reply', 'Sent once to someone who writes to this number for the first time and is not a contact yet. A flow that matches their first message answers instead.'),
    defaultReplyCard(ui, 'fallback', 'No-match reply', 'Sent when a known contact types something no flow understands, at most once a day per person. A tapped button or a picture does not trigger it.'),
  ];
}

/** One default reply (welcome or no-match): its words and buttons, and the switch that makes it send. */
function defaultReplyCard(ui: CrmUi, kind: 'welcome' | 'fallback', title: string, explanation: string): HTMLElement {
  const current = ui.data.defaults[kind];
  const reply = area(kind === 'welcome' ? 'Hi! Thanks for writing to us. How can we help?' : 'Sorry, I did not catch that. Reply PRICE for plans or CALL to talk to us.', 3);
  reply.value = current?.reply ?? '';
  const buttons = input('Optional buttons, separated by commas (up to 3)');
  buttons.value = current?.buttons.join(', ') ?? '';
  const save = button(current ? 'Save changes' : 'Save reply', 'btn btn-primary', () => void ui.run('setDefaultReply', { kind, reply: reply.value, buttons: buttons.value.split(',').map((b) => b.trim()).filter(Boolean) }, 'Saved'));
  const actions = current
    ? [
        h('span', { class: `pill ${current.enabled ? 'state-published' : 'state-due'}` }, current.enabled ? 'On' : 'Off'),
        button(current.enabled ? 'Turn off' : 'Turn on', current.enabled ? 'btn' : 'btn btn-primary', () => (current.enabled ? void ui.run('setDefaultEnabled', { kind, enabled: false }, 'Turned off') : confirmed(`Turn on the ${title.toLowerCase()}? It replies to real people on WhatsApp.`, () => void ui.run('setDefaultEnabled', { kind, enabled: true }, 'Turned on')))),
        button('Remove', 'btn', () => confirmed(`Remove the ${title.toLowerCase()}?`, () => void ui.run('clearDefaultReply', { kind }, 'Removed'))),
      ]
    : [];
  return card(title, h('p', { class: 'muted' }, explanation), field('Reply', reply), field('Buttons', buttons), h('div', { class: 'c-row' }, save, ...actions));
}

/** A read-only box with an address that selects itself when clicked. */
function shown(value: string, label: string): HTMLInputElement {
  const box = h('input', { type: 'text', readonly: '', 'aria-label': label });
  box.value = value;
  box.addEventListener('focus', () => box.select());
  return box;
}

/** Links and QR: an address that counts who opens it, then opens WhatsApp with the message and campaign code already written. */
function linksView(ui: CrmUi): HTMLElement[] {
  const { data } = ui;
  const name = input('Spring poster');
  const phone = input('Business number, such as 919800000001');
  const words = input('Optional words before the code, such as Hi, I saw your poster');
  const code = input('Optional code, 3 to 12 letters or numbers (made from the name if empty)');
  const create = card(
    'New tracked link',
    h('p', { class: 'muted' }, 'Put the link behind a QR code, a bio or an ad. Each visit is counted as a view; each message that arrives with its code is counted as a lead, so you can see how many who looked went on to write.'),
    field('Name', name),
    field('The business WhatsApp number it opens', phone, 'The number customers write to, with the country code.'),
    field('Pre-written message', words),
    field('Code', code),
    button('Create link', 'btn btn-primary', () => void ui.run('createLink', { name: name.value, phone: phone.value, text: words.value, code: code.value || undefined }, 'Link created')),
  );
  const address = (id: string): string => `${window.location.origin}/publisher/api/whatsapp-link?b=${encodeURIComponent(data.brand)}&l=${encodeURIComponent(id)}`;
  const pictureUrl = (id: string, format: 'svg' | 'png'): string => `/publisher/api/whatsapp-qr?b=${encodeURIComponent(data.brand)}&l=${encodeURIComponent(id)}${format === 'png' ? '&format=png' : ''}`;
  const picture = (id: string, format: 'svg' | 'png', alt: string): HTMLImageElement => h('img', { src: pictureUrl(id, format), alt, width: '120', height: '120', class: 'qr-img' });
  const rows = data.links.map((l) => [
    h('span', {}, h('b', {}, l.name), h('br'), h('span', { class: 'muted' }, `Code ${l.code} · +${l.phone}`)),
    shown(address(l.id), `Address of ${l.name}`),
    text(`${l.views} views · ${l.messages} messages from ${l.people} people${l.views > 0 ? ` · ${Math.round((l.people / l.views) * 100)}% wrote` : ''}`),
    h('span', { class: 'qr-cell' }, picture(l.id, 'svg', `QR code for ${l.name}`), h('a', { class: 'btn', href: pictureUrl(l.id, 'png'), download: `whatsapp-qr-${l.code.toLowerCase()}.png` }, 'Download PNG'), h('a', { class: 'btn', href: pictureUrl(l.id, 'svg'), download: `whatsapp-qr-${l.code.toLowerCase()}.svg` }, 'Download SVG')),
    h('span', { class: 'c-row' }, button('Copy', 'btn', () => void navigator.clipboard?.writeText(address(l.id)).then(() => window.alert('Copied.'))), button('Delete', 'btn', () => confirmed(`Delete the link "${l.name}"? Anyone using it will see that it is not active.`, () => void ui.run('deleteLink', { id: l.id }, 'Link deleted')))),
  ]);
  return [
    create,
    card(`Tracked links (${data.links.length})`, h('p', { class: 'muted' }, 'Scan the QR code to test it. It holds the link\'s address, which is permanent, so a printed code keeps working. Views also count people whose phone previews the link, so treat them as a little high.'), rows.length === 0 ? empty('No links yet.') : table(['Link', 'Address', 'Results', 'QR code', ''], rows)),
  ];
}

/** Where new messages are reported to another system, for the Developers page. */
export function eventsCard(ui: CrmUi): HTMLElement {
  const { data } = ui;
  const url = input('https://example.com/whatsapp-events', data.eventsUrl ?? '');
  return card(
    'Events to another system',
    h('p', { class: 'muted' }, 'Each new message to this client\'s number is posted to your address as JSON (event message.received: id, from, name, text, time), signed with a secret in the X-Social-Signature header (sha256 HMAC of the body). The address must be public https.'),
    field('Address', url),
    h('div', { class: 'c-row' },
      button(data.eventsUrl ? 'Save a new address' : 'Start sending events', 'btn btn-primary', () => void ui.run('setEvents', { url: url.value }, 'Events switched on').then((r) => { if (r?.['secret']) window.prompt('Copy this secret now. It is shown only once; the other system needs it to check the signature:', String(r['secret'])); })),
      data.eventsUrl ? button('Stop', 'btn', () => confirmed('Stop sending events?', () => void ui.run('clearEvents', {}, 'Events stopped'))) : null,
    ),
  );
}

export function crmSection(section: CrmSection, ui: CrmUi, redraw: () => void): HTMLElement[] {
  switch (section) {
    case 'contacts':
      return contactsView(ui);
    case 'templates':
      return templatesView(ui);
    case 'campaigns':
      return campaignsView(ui);
    case 'sequences':
      return sequencesView(ui, redraw);
    case 'flows':
      return flowsView(ui);
    case 'links':
      return linksView(ui);
    case 'connectors':
      return connectorsView({ data: ui.data, brand: ui.brand ?? ui.data.brand, notice: ui.notice ?? null, reload: ui.reload ?? (async () => redraw()) }, redraw);
  }
}
