import type { CampaignData, CampaignStateData } from '../shared/status.ts';
import type { ClientSummary } from './clients.ts';
import { safeHttpsUrl } from './calendar.ts';
import { button, h } from './ui.ts';

/** What the campaigns card needs from the page. Each call resolves to an explanation when it did not work, or null when it did (the page then reloads). */
export interface CampaignsContext {
  /** True while the pause-everything switch for paid ads is on. */
  adsPausedAll(): boolean;
  adsAct(payload: Record<string, unknown>): Promise<string | null>;
  uploadAdPicture(brand: string, id: string, adId: string, file: File): Promise<string | null>;
}

const STATE_WORDS: Record<CampaignStateData, string> = {
  draft: 'Draft',
  'awaiting-approval': 'Waiting for approval',
  approved: 'Approved, not sent yet',
  created: 'Made on Meta, paused',
  'in-review': 'Meta is checking the ads',
  delivering: 'Live',
  paused: 'Paused',
  rejected: 'Rejected by Meta',
  completed: 'Finished',
  error: 'Stopped by a problem',
};

/** True while someone has typed in a campaign editor and not saved yet: the page must not refresh itself and wipe it. */
let dirty = false;
export const campaignEditing = (): boolean => dirty;

const rupees = (n: number): string => `₹${Math.round(n).toLocaleString('en-IN')}`;
const day = (iso: string): string => new Date(`${iso}T00:00:00+05:30`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
const tomorrow = (): string => new Date(Date.now() + 86_400_000 + 5.5 * 3_600_000).toISOString().slice(0, 10);
const inDays = (n: number): string => new Date(Date.now() + n * 86_400_000 + 5.5 * 3_600_000).toISOString().slice(0, 10);

function field(label: string, control: Node, hint?: string): HTMLElement {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, hint ? h('span', { class: 'muted small' }, hint) : null);
}

const input = (value: string, attrs: Record<string, string> = {}): HTMLInputElement => {
  const el = h('input', { class: 'text-input', ...attrs });
  el.value = value;
  el.addEventListener('input', () => (dirty = true));
  return el;
};

/** Runs an action, shows "Working…" and the result in `message`, and clears the unsaved mark when it worked. */
function runner(message: HTMLElement): (work: () => Promise<string | null>, doing: string) => void {
  return (work, doing) => {
    message.textContent = doing;
    message.classList.remove('is-error');
    void work().then((problem) => {
      if (problem) {
        message.textContent = problem;
        message.classList.add('is-error');
      } else dirty = false;
    });
  };
}

// ---- A new campaign ---------------------------------------------------------------------------------------------

function newCampaignForm(client: ClientSummary, ctx: CampaignsContext): HTMLElement {
  const message = h('p', { class: 'form-message', role: 'status' });
  const run = runner(message);
  const name = input('', { 'aria-label': 'Campaign name', placeholder: 'e.g. Diwali offer', maxlength: '80' });
  const area = input('', { 'aria-label': 'City', placeholder: 'e.g. Pune', maxlength: '60' });
  const radius = input('20', { type: 'number', min: '17', max: '80', 'aria-label': 'Radius in kilometres' });
  const ageMin = input('24', { type: 'number', min: '18', max: '65', 'aria-label': 'Youngest age' });
  const ageMax = input('55', { type: 'number', min: '18', max: '65', 'aria-label': 'Oldest age' });
  const budget = input('5000', { type: 'number', min: '500', 'aria-label': 'Total budget in rupees' });
  const start = input(tomorrow(), { type: 'date', 'aria-label': 'Start day' });
  const end = input(inDays(10), { type: 'date', 'aria-label': 'End day' });
  const goal = h('select', { class: 'text-input', 'aria-label': 'Where chats go' });
  goal.append(h('option', { value: 'messenger' }, 'Messenger (the Page is enough)'), h('option', { value: 'whatsapp' }, 'WhatsApp (the Page needs a WhatsApp Business number)'));
  goal.addEventListener('change', () => (dirty = true));
  const offer = h('textarea', { class: 'caption-input', rows: '3', maxlength: '300', 'aria-label': 'What the business offers', placeholder: 'What does the business offer, in a sentence? e.g. Websites for small restaurants, live in 7 working days.' });
  offer.addEventListener('input', () => (dirty = true));
  const audience = input('', { 'aria-label': 'Who buys', placeholder: 'Who buys? (a few words, optional)', maxlength: '200' });
  const make = button('Make the plan', 'btn btn-primary', () => {
    run(
      () => ctx.adsAct({ action: 'create', brand: client.brand, name: name.value, areaName: area.value, radiusKm: Number(radius.value), ageMin: Number(ageMin.value), ageMax: Number(ageMax.value), totalBudget: Number(budget.value), startDate: start.value, endDate: end.value, goal: goal.value, brief: { business: client.label, offer: offer.value, audience: audience.value, area: area.value } }),
      'Finding the city and writing the ideas and ads…',
    );
  });
  return h(
    'div',
    { class: 'camp-form camp-editor' },
    h('p', { class: 'muted' }, 'Tell us where, how much and when. We write three ideas and six ads for you to check. Nothing is sent to Meta until you approve it.'),
    h('div', { class: 'grid-form' }, field('Campaign name', name), field('City', area, 'Meta must know it, e.g. Pune'), field('Radius (km)', radius, 'Meta allows 17 to 80 km around a city'), field('Ages', h('div', { class: 'row-pair' }, ageMin, ageMax)), field('Total budget (₹)', budget, 'The most this campaign can ever spend'), field('Start day', start), field('End day', end, 'At most 31 days')),
    field('Where do chats go?', goal, 'Where people land when they tap the ad'),
    field('What the business offers', offer),
    audience,
    h('div', { class: 'actions' }, make),
    message,
  );
}

// ---- One campaign -----------------------------------------------------------------------------------------------

function resultsBlock(c: CampaignData): HTMLElement | null {
  if (!c.results) return null;
  const r = c.results;
  const perChat = r.chats > 0 ? rupees(r.spend / r.chats) : '–';
  const rows = c.ads.filter((a) => r.perAd[a.id]).map((a) => {
    const x = r.perAd[a.id]!;
    return h('tr', {}, h('td', {}, a.headline), h('td', {}, rupees(x.spend)), h('td', {}, String(x.chats)), h('td', {}, x.chats > 0 ? rupees(x.spend / x.chats) : '–'));
  });
  return h(
    'div',
    { class: 'camp-results' },
    h('div', { class: 'stat-row' }, stat(rupees(r.spend), `spent of ${rupees(c.totalBudget)}`), stat(String(r.chats), 'WhatsApp chats'), stat(perChat, 'cost per chat'), stat(r.reach.toLocaleString('en-IN'), 'people reached')),
    rows.length > 0 ? h('table', { class: 'camp-table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Ad'), h('th', {}, 'Spent'), h('th', {}, 'Chats'), h('th', {}, 'Per chat'))), h('tbody', {}, ...rows)) : null,
    h('p', { class: 'muted small' }, `Numbers from Meta at ${new Date(r.at).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata' })}. They can change a little afterwards.`),
  );
}

const stat = (value: string, label: string): HTMLElement => h('div', { class: 'stat' }, h('b', {}, value), h('span', { class: 'muted small' }, label));

function adEditor(c: CampaignData, ctx: CampaignsContext, locked: boolean, message: HTMLElement, run: ReturnType<typeof runner>): { node: HTMLElement; collect: () => Array<Record<string, unknown>> } {
  const rows: Array<() => Record<string, unknown>> = [];
  const nodes = c.ads.map((ad, index) => {
    const flags = c.policies.find((p) => p.adId === ad.id)?.flags ?? [];
    const headline = input(ad.headline, { maxlength: '60', 'aria-label': 'Headline' });
    const text = h('textarea', { class: 'caption-input', rows: '3', maxlength: '400', 'aria-label': 'Text' });
    text.value = ad.text;
    text.addEventListener('input', () => (dirty = true));
    const on = h('input', { type: 'checkbox' });
    on.checked = ad.enabled;
    on.addEventListener('change', () => (dirty = true));
    headline.disabled = text.disabled = on.disabled = locked;
    rows.push(() => ({ id: ad.id, headline: headline.value, text: text.value, enabled: on.checked }));
    const shown = safeHttpsUrl(ad.imageUrl, location.origin);
    const picture = shown ? h('img', { class: 'ad-thumb', src: shown, alt: `Picture of ad ${index + 1}`, referrerpolicy: 'no-referrer' }) : h('div', { class: 'ad-thumb ad-thumb-empty' }, 'No picture');
    const file = h('input', { type: 'file', accept: 'image/jpeg', class: 'visually-hidden' });
    file.addEventListener('change', () => {
      const chosen = file.files?.[0];
      file.value = '';
      if (!chosen) return;
      if (chosen.type !== 'image/jpeg') return void ((message.textContent = 'The picture must be a JPG.'), message.classList.add('is-error'));
      if (chosen.size > 4 * 1024 * 1024) return void ((message.textContent = 'That picture is over 4 MB.'), message.classList.add('is-error'));
      run(() => ctx.uploadAdPicture(c.brand, c.id, ad.id, chosen), 'Saving the picture…');
    });
    return h(
      'div',
      { class: `ad-edit${ad.enabled ? '' : ' ad-off'}` },
      picture,
      h('div', { class: 'ad-fields' },
        h('label', { class: 'check-row' }, on, h('span', {}, `Ad ${index + 1} · idea ${ad.idea}`)),
        headline,
        text,
        ...flags.map((f) => h('p', { class: 'bad-text small' }, f.message)),
        locked ? null : h('div', { class: 'actions' }, button(ad.imageKey ? 'Change picture' : 'Add picture', 'btn btn-quiet', () => file.click()), file),
      ),
    );
  });
  return { node: h('div', { class: 'ad-grid' }, ...nodes), collect: () => rows.map((r) => r()) };
}

function campaignPanel(client: ClientSummary, c: CampaignData, ctx: CampaignsContext): HTMLElement {
  const message = h('p', { class: 'form-message', role: 'status' });
  const run = runner(message);
  const act = (payload: Record<string, unknown>, doing: string): void => run(() => ctx.adsAct({ brand: c.brand, id: c.id, ...payload }), doing);
  const editable = c.state === 'draft' || c.state === 'awaiting-approval' || c.state === 'approved';
  const editor = adEditor(c, ctx, !editable, message, run);

  const buttons: Array<HTMLElement | null> = [];
  if (editable) {
    buttons.push(button('Save changes', 'btn', () => act({ action: 'edit', patch: { ads: editor.collect() } }, 'Saving…')));
    if (c.state === 'approved') {
      buttons.push(button('Send to Meta (paused)', 'btn', () => act({ action: 'send' }, 'Sending to Meta, paused…')));
      buttons.push(button('Send and switch on', 'btn btn-primary', () => {
        if (confirm(`Send "${c.name}" to Meta and switch it on? It can spend up to ${rupees(c.totalBudget)} until ${day(c.endDate)}.`)) act({ action: 'send', live: true }, 'Sending to Meta and switching on…');
      }));
    } else {
      buttons.push(button('Approve this version', 'btn btn-primary', () => {
        if (dirty) return void ((message.textContent = 'Save your changes first.'), message.classList.add('is-error'));
        act({ action: 'approve' }, 'Approving…');
      }));
    }
    buttons.push(button('Delete', 'btn btn-quiet btn-danger', () => { if (confirm('Delete this draft?')) act({ action: 'delete' }, 'Deleting…'); }));
  }
  if (c.state === 'created') buttons.push(button('Switch on', 'btn btn-primary', () => { if (confirm(`Switch "${c.name}" on? It can spend up to ${rupees(c.totalBudget)}.`)) act({ action: 'send', live: true }, 'Switching on…'); }));
  if (c.state === 'in-review' || c.state === 'delivering') buttons.push(button('Pause', 'btn btn-danger', () => act({ action: 'pause' }, 'Pausing…')));
  if (c.state === 'paused') buttons.push(button('Switch on again', 'btn btn-primary', () => act({ action: 'resume' }, 'Switching on…')));
  if (c.state === 'error' && c.onMeta === false && c.approvedBy) buttons.push(button('Try sending again', 'btn', () => act({ action: 'send' }, 'Sending to Meta…')));
  if (c.state === 'error' && c.onMeta) {
    buttons.push(button('Try sending again', 'btn', () => act({ action: 'send' }, 'Sending to Meta…')));
    buttons.push(button('Start over (remove from Meta)', 'btn btn-quiet btn-danger', () => {
      if (confirm('Remove what the failed send made on Meta (it is all paused) and make this a draft again? Nothing is deleted if anything is running.')) act({ action: 'startOver' }, 'Removing from Meta…');
    }));
  }

  const approvedNote = c.state === 'approved' ? h('p', { class: 'good-text' }, `Approved by ${c.approvedBy ?? 'staff'}. This exact version can be sent. Any change takes the approval back.`) : null;
  const problems = editable && c.problems.length > 0 ? h('div', { class: 'note' }, h('b', {}, 'Before it can be approved:'), h('ul', {}, ...c.problems.map((p) => h('li', {}, p.message)))) : null;
  const autopilot = ['in-review', 'delivering', 'paused', 'created'].includes(c.state) || editable ? autopilotPicker(c, act) : null;
  const open = c.suggestions.filter((s) => s.state === 'open');

  return h(
    'div',
    { class: 'camp camp-editor' },
    h('div', { class: 'camp-head' }, h('h3', {}, c.name), h('span', { class: `state-pill state-${c.state}` }, STATE_WORDS[c.state])),
    h('p', { class: 'muted' }, `${c.goal === 'messenger' ? 'Messenger' : 'WhatsApp'} · ${c.area.name}, ${c.area.radiusKm} km · ages ${c.ageMin}–${c.ageMax} · ${day(c.startDate)} to ${day(c.endDate)} · most it can spend ${rupees(c.totalBudget)} (about ${rupees(c.perDay)} a day)`),
    c.budgetNote ? h('p', { class: 'muted small' }, c.budgetNote) : null,
    c.lastError ? h('p', { class: 'bad-text' }, `Problem: ${c.lastError}`) : null,
    c.state === 'rejected' ? h('p', { class: 'bad-text' }, 'Meta rejected the ads. Edit the words and make a new campaign.') : null,
    c.manualPause && c.state === 'paused' ? h('p', { class: 'muted' }, 'Paused by a person or on Meta. It stays paused until a person switches it on.') : null,
    c.ideas.length > 0 && editable ? h('div', { class: 'camp-ideas' }, ...c.ideas.map((i) => h('p', { class: 'muted small' }, h('b', {}, `Idea ${i.id}: ${i.title}. `), i.why))) : null,
    resultsBlock(c),
    ...open.map((s) => h('div', { class: 'note' }, h('p', {}, s.message), h('div', { class: 'actions' }, button('Pause that ad', 'btn', () => act({ action: 'suggestion', suggestionId: s.id, apply: true }, 'Pausing the ad…')), button('Leave it running', 'btn btn-quiet', () => act({ action: 'suggestion', suggestionId: s.id, apply: false }, 'Saving…'))))),
    editor.node,
    problems,
    approvedNote,
    autopilot,
    h('div', { class: 'actions' }, ...buttons),
    message,
    c.log.length > 0 ? h('details', { class: 'camp-log' }, h('summary', {}, 'What happened'), h('ul', {}, ...c.log.slice(-12).reverse().map((l) => h('li', { class: 'muted small' }, `${new Date(l.at).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata' })} · ${l.by}: ${l.what}`)))) : null,
  );
}

function autopilotPicker(c: CampaignData, act: (payload: Record<string, unknown>, doing: string) => void): HTMLElement {
  const select = h('select', { class: 'btn', 'aria-label': 'Autopilot' });
  select.append(h('option', { value: 'starter' }, 'Starter: only suggest'), h('option', { value: 'smart' }, 'Smart: also pause clearly losing ads'));
  select.value = c.autopilot;
  select.addEventListener('change', () => act({ action: 'autopilot', mode: select.value }, 'Saving…'));
  return h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Autopilot'), select, h('span', { class: 'muted small' }, 'The system never raises the budget and never switches anything on by itself.'));
}

// ---- The card ---------------------------------------------------------------------------------------------------

/** The Ad campaigns card on a client's page. Shown only once the client's paid ads are connected. */
export function campaignsCard(client: ClientSummary, ctx: CampaignsContext): HTMLElement | null {
  if (!client.ads) return null;
  const allPaused = ctx.adsPausedAll();
  const message = h('p', { class: 'form-message', role: 'status' });
  const run = runner(message);
  const cap = input(client.monthlyCap ? String(client.monthlyCap) : '', { type: 'number', min: '0', 'aria-label': 'Monthly cap in rupees', placeholder: 'e.g. 15000' });
  const form = h('div', { class: 'camp-new', hidden: '' }, newCampaignForm(client, ctx));
  const live = client.campaigns.filter((c) => !['completed', 'rejected'].includes(c.state));
  const past = client.campaigns.filter((c) => ['completed', 'rejected'].includes(c.state));
  return h(
    'div',
    { class: 'panel-card camp-card' },
    h('div', { class: 'card-head' }, h('h2', {}, 'Ad campaigns'), button('New campaign', 'btn btn-primary', () => { form.hidden = !form.hidden; })),
    allPaused ? h('p', { class: 'banner banner-warn', role: 'status' }, 'All paid ads are paused. Nothing can be approved, sent or switched on until the switch is turned off.') : null,
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Monthly spending cap for this client'), h('div', { class: 'row-pair' }, cap, button('Save cap', 'btn', () => run(() => ctx.adsAct({ action: 'cap', brand: client.brand, monthlyCap: Number(cap.value || 0) }), 'Saving…'))), h('span', { class: 'muted small' }, 'The most all this client\'s campaigns together may spend in a month. Nothing can be approved until it is set.')),
    form,
    live.length === 0 && past.length === 0 ? h('p', { class: 'empty' }, 'No campaigns yet.') : null,
    ...live.map((c) => campaignPanel(client, c, ctx)),
    past.length > 0 ? h('details', { class: 'camp-past' }, h('summary', {}, `Finished or rejected (${past.length})`), ...past.map((c) => campaignPanel(client, c, ctx))) : null,
    message,
    h('div', { class: 'actions' }, button(allPaused ? 'Turn the pause switch off' : 'Pause all paid ads (every client)', allPaused ? 'btn' : 'btn btn-quiet btn-danger', () => {
      if (allPaused || confirm('Pause every live paid ads campaign for every client now?')) run(() => ctx.adsAct({ action: 'pauseAll', on: !allPaused }), 'Working…');
    })),
  );
}
