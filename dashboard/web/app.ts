/** The calendar page. Every piece of text goes into the page as text, never as HTML. */
import type { AnalyticsData } from '../shared/analytics.ts';
import type { InboxData } from '../shared/inbox.ts';
import { brandCountWords } from './brand-count.ts';
import { NO_PAUSES, parseStatus, PLATFORMS, type ChannelHealth, type Platform, type PostingDaysData, type PostState, type StatusPost, type StatusResponse } from '../shared/status.ts';
import {
  addDays,
  addMonths,
  brandLabel,
  dayKeyOf,
  formatDateTime,
  formatDayHeader,
  formatDayLabel,
  formatHourLabel,
  formatMonth,
  captionProblem,
  captionStats,
  dropTime,
  mayLandOn,
  MAX_DAYS_AHEAD,
  formatTime,
  groupByDay,
  hourOf,
  minuteOf,
  monthGrid,
  MAX_CAPTION_LENGTH,
  MAX_HASHTAGS,
  monthOf,
  safeHttpsUrl,
  stateLabel,
  stateMark,
  weekDays,
  weekdayName,
} from './calendar.ts';
import { applyStoredTheme, currentTheme, setTheme } from './theme.ts';
import { brandMark, button, h, icon, platformLabel, statusMark, type Child } from './ui.ts';
import { googleLocationPicker } from './google-pick.ts';
import { channelPicker, clientPage, clientsPage, type ClientsContext } from './clients-page.ts';
import { summarizeClients, type ClientSummary } from './clients.ts';
import { helpPage } from './help-page.ts';
import { reviewPage, resetReview } from './review-page.ts';
import { addClientForm } from './add-client.ts';
import { rememberStoreLink } from './store-card.ts';
import { clientOption, dropdown } from './dropdown.ts';
import { makeDraggable, type DragRules } from './drag.ts';
import { newPostForm } from './new-post.ts';
import { startMakeStatus } from './make-status.ts';
import { inboxIcon, inboxPage } from './inbox-page.ts';
import { syncFlowBuilder } from './flow-builder-page.ts';
import { whatsappIcon, whatsappPage, type WhatsAppCommand } from './whatsapp-page.ts';
import type { WhatsAppData } from '../shared/whatsapp.ts';
import type { CrmData } from '../shared/whatsapp-crm.ts';
import { parseRoute, routeHash, type Route } from './route.ts';

type View = 'day' | 'week' | 'month' | 'list';

interface State {
  view: View;
  /** Any day inside the period being looked at. */
  cursor: string;
  /** The channel being looked at (see channelKey), or null for all. */
  channel: string | null;
  showEarlier: boolean;
  data: StatusResponse | null;
  error: string | null;
  /** A one-off message, e.g. the result of connecting a channel. */
  notice: { kind: 'ok' | 'warn'; text: string } | null;
  /** Which screen is showing (mirrors the address). */
  route: Route;
  /** The calendar shows only this client's posts and channels; null means every client. */
  calendarClient: string | null;
  loadedAt: number | null;
  loading: boolean;
  /** Scroll position of the hourly grid, kept across refreshes; null means "go to the first post". */
  gridScroll: number | null;
}

const REFRESH_MS = 5 * 60 * 1000;
const STALE_MS = 60 * 1000;
const PREFS_KEY = 'calendar.prefs';
const LIST_DAYS_BACK = 1;
const MONTH_CHIPS_PER_DAY = 3;
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const STATE_HELP: Record<PostState, string> = {
  published: 'This post is live.',
  scheduled: 'Goes out automatically at the scheduled time.',
  due: 'Its time has come. It should appear within the hour.',
  missed: 'Its time passed and it is not on the account.',
  unknown: 'The account could not be checked, so its status is not known.',
  skipped: 'This post was skipped, so it will not be sent. You can undo that until its time comes.',
  paused: 'This post is held back by a pause. It is sent when the pause ends, unless its time comes first: then it is skipped, not sent late.',
};
const state: State = {
  view: 'week',
  cursor: dayKeyOf(Date.now()),
  channel: null,
  showEarlier: false,
  data: null,
  error: null,
  loadedAt: null,
  loading: false,
  gridScroll: null,
  notice: null,
  route: parseRoute(location.hash),
  calendarClient: null,
};

function required<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing #${id} in the page`);
  return element as T;
}
const root = required<HTMLElement>('app');
const dialog = required<HTMLDialogElement>('detail');
const picker = required<HTMLDialogElement>('picker');
const narrow = window.matchMedia('(max-width: 900px)');

function loadPrefs(): void {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return;
    const prefs = JSON.parse(raw) as { view?: unknown; channel?: unknown };
    if (prefs.view === 'day' || prefs.view === 'week' || prefs.view === 'month' || prefs.view === 'list') state.view = prefs.view;
    if (typeof prefs.channel === 'string') state.channel = prefs.channel;
  } catch {
    // Saved preferences are a convenience; the page works without them.
  }
}

function savePrefs(): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ view: state.view, channel: state.channel }));
  } catch {
    // Same: ignore storage that is unavailable.
  }
}

const today = (): string => dayKeyOf(Date.now());
const shorten = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);
const snippet = (caption: string, max = 90): string => shorten(caption.split('\n').find((line) => line.trim()) ?? '', max);
const channelKey = (channel: ChannelHealth): string => `${channel.platform}:${channel.account ?? channel.brands.join(',')}`;
const channelName = (channel: ChannelHealth): string => channel.account ?? platformLabel(channel.platform);
const pictureOf = (post: StatusPost): string | null =>
  safeHttpsUrl(post.image, location.origin) ?? safeHttpsUrl(post.mediaUrl, location.origin);

function channelOf(post: StatusPost): ChannelHealth | undefined {
  return state.data?.channels.find((c) => c.platform === post.platform && c.brands.includes(post.brand));
}

function visiblePosts(): StatusPost[] {
  const posts = (state.data?.posts ?? []).filter((p) => !state.calendarClient || p.brand === state.calendarClient);
  const selected = state.data?.channels.find((c) => channelKey(c) === state.channel);
  if (!selected) return posts;
  return posts.filter(
    (p) =>
      selected.brands.includes(p.brand) &&
      (p.platform === selected.platform || p.crossposts.some((c) => c.platform === selected.platform && c.account === selected.account)),
  );
}

/** The channel's picture, or its first letter, with a small badge for the platform. */
function avatar(channel: ChannelHealth | undefined, fallback: string): HTMLElement {
  const picture = channel ? safeHttpsUrl(channel.avatar, location.origin) : null;
  const letter = (channel ? channelName(channel) : fallback).charAt(0).toUpperCase();
  return h(
    'span',
    { class: 'avatar', 'aria-hidden': 'true' },
    picture ? h('img', { src: picture, alt: '', referrerpolicy: 'no-referrer' }) : h('span', { class: 'avatar-letter' }, letter),
    channel ? h('span', { class: 'badge' }, brandMark(channel.platform)) : null,
  );
}

function pill(postState: PostState): HTMLElement {
  return h('span', { class: `pill state-${postState}` }, h('span', { 'aria-hidden': 'true' }, stateMark(postState)), ` ${stateLabel(postState)}`);
}

function thumbnail(post: StatusPost): HTMLElement {
  const source = pictureOf(post);
  if (!source) return h('div', { class: 'thumb thumb-empty' }, 'No image');
  return h('img', { class: 'thumb', src: source, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
}

function describe(post: StatusPost): string {
  return `${brandLabel(post.brand)}, ${formatDateTime(post.date)}, ${stateLabel(post.state)}`;
}

/** Where a post may be dropped (see mayLandOn). */
const mayLand = (post: StatusPost, day: string, hour: number | null): boolean => mayLandOn(post, day, hour, state.data?.posts ?? [], Date.now());

/** Moves a post to the day (and hour) it was dropped on, then shows the calendar as it now is. */
async function movePost(post: StatusPost, day: string, hour: number | null): Promise<void> {
  const time = dropTime(post, hour);
  const problem = await sendEdit(post, 'move', JSON.stringify({ day, time }), 'application/json');
  state.notice = problem
    ? { kind: 'warn', text: problem }
    : { kind: 'ok', text: `Post moved to ${formatDayLabel(day)} at ${formatTime(`${day}T${time}:00+05:30`)}.` };
  await load();
}

const dragRules: DragRules = { allowed: mayLand, drop: (post, day, hour) => void movePost(post, day, hour) };

/** A post inside an hourly cell: a small preview, like a draft in a calendar slot. */
function slotPost(post: StatusPost, large: boolean): HTMLElement {
  const element = h(
    'button',
    { type: 'button', class: `slot-post state-${post.state}`, 'aria-label': describe(post), title: `${brandLabel(post.brand)} · ${stateLabel(post.state)}` },
    large ? thumbnail(post) : avatar(channelOf(post), post.brand),
    h(
      'span',
      { class: 'slot-text' },
      h('span', { class: 'slot-time' }, h('span', { 'aria-hidden': 'true', class: 'slot-mark' }, stateMark(post.state)), ` ${formatTime(post.date)}`),
      h('span', { class: 'slot-snippet' }, snippet(post.caption, large ? 120 : 60)),
    ),
  );
  element.addEventListener('click', () => openDetail(post));
  if (post.editable) makeDraggable(element, post, dragRules);
  return element;
}

/** A post as a card: used in the list and in the stacked layout on small screens. */
function postCard(post: StatusPost): HTMLElement {
  const card = h(
    'button',
    { type: 'button', class: `card state-${post.state}`, 'aria-label': describe(post) },
    thumbnail(post),
    h(
      'div',
      { class: 'card-body' },
      h('div', { class: 'card-meta' }, avatar(channelOf(post), post.brand), h('span', { class: 'time' }, formatTime(post.date)), h('span', { class: 'client' }, brandLabel(post.brand))),
      h('div', { class: 'pills' }, pill(post.state), editedTag(post)),
      h('p', { class: 'snippet' }, snippet(post.caption)),
    ),
  );
  card.addEventListener('click', () => openDetail(post));
  return card;
}

function monthChip(post: StatusPost): HTMLElement {
  const chip = h(
    'button',
    { type: 'button', class: `mchip state-${post.state}`, 'aria-label': describe(post), title: `${brandLabel(post.brand)} · ${stateLabel(post.state)}` },
    h('span', { class: 'mmark', 'aria-hidden': 'true' }, stateMark(post.state)),
    h('span', { class: 'mtime' }, formatTime(post.date)),
    h('span', { class: 'mtext' }, snippet(post.caption, 40)),
  );
  chip.addEventListener('click', () => openDetail(post));
  if (post.editable) makeDraggable(chip, post, dragRules);
  return chip;
}

function field(label: string, value: string): HTMLElement {
  return h('div', { class: 'field' }, h('span', { class: 'field-label' }, label), h('span', {}, value));
}

function editedTag(post: StatusPost): HTMLElement | false {
  return post.edited && h('span', { class: 'tag-edited', title: 'Changed in the dashboard' }, 'Edited');
}

const MAX_PICTURE_BYTES = 4 * 1024 * 1024;

/** Sends one change to the server; resolves to an explanation when it did not work. */
async function sendEdit(post: StatusPost, action: 'caption' | 'variants' | 'image' | 'revert' | 'skip' | 'unskip' | 'move', body?: BodyInit, contentType?: string): Promise<string | null> {
  try {
    const response = await fetch(`/api/edit?post=${encodeURIComponent(post.id)}&action=${action}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: contentType ? { 'Content-Type': contentType } : {},
      body,
    });
    if (response.status === 401) {
      location.replace('/login');
      return 'You were signed out.';
    }
    if (response.ok) return null;
    const answer: unknown = await response.json().catch(() => null);
    return messageOf(answer) ?? `The server answered ${response.status}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** After a saved change: fetch the fresh feed and show the same post again. */
async function reopenAfterChange(id: string, mode: 'view' | 'edit'): Promise<void> {
  await load();
  const fresh = state.data?.posts.find((p) => p.id === id);
  if (fresh) openDetail(fresh, mode);
  else dialog.close();
}

/** What each platform reads best as; shown under its caption so a client knows what to aim for. */
const PLATFORM_HINTS: Record<Platform, string> = {
  instagram: 'Instagram reads best short, with 3 to 5 hashtags.',
  facebook: 'Facebook reads best at 40 to 80 words, with 0 to 2 hashtags.',
  linkedin: 'LinkedIn reads best a little longer, 120 to 250 words, with 0 to 3 hashtags.',
  google: 'Google shows plain text only: 2 to 4 sentences, no hashtags.',
};

/** The platforms a post goes to, in the usual order; only these can have a caption of their own. */
function platformsOf(post: StatusPost): Platform[] {
  const going = new Set<Platform>(post.crossposts.map((c) => c.platform));
  if (post.channels === null || post.channels.includes('instagram')) going.add('instagram');
  return PLATFORMS.filter((p) => going.has(p));
}

function editPanel(post: StatusPost): HTMLElement {
  const message = h('p', { class: 'form-message', role: 'status' });
  const show = (text: string, isError: boolean): void => {
    message.textContent = text;
    message.classList.toggle('is-error', isError);
  };
  const buttons: Array<HTMLButtonElement | HTMLInputElement> = [];
  const busy = (working: boolean): void => {
    for (const element of buttons) element.disabled = working;
  };

  const area = h('textarea', { class: 'caption-input', rows: '12', 'aria-label': 'Caption', maxlength: String(MAX_CAPTION_LENGTH * 2) });
  area.value = post.caption;
  const count = h('p', { class: 'muted counter' });

  // One caption for everything, or a caption of its own for a platform. `texts` holds what is typed for each tab, `own` the platforms that have their own.
  const targets = platformsOf(post);
  let tab: 'main' | Platform = 'main';
  const texts: Record<string, string> = { main: post.caption };
  const own = new Set<Platform>();
  for (const platform of targets) {
    const saved = post.variants[platform]?.caption;
    if (saved !== undefined) {
      own.add(platform);
      texts[platform] = saved;
    }
  }
  const hint = h('p', { class: 'muted' });
  const useMain = button('Use the main caption', 'btn btn-quiet', () => {
    if (tab === 'main') return;
    own.delete(tab);
    texts[tab] = texts['main'] ?? '';
    area.value = texts['main'] ?? '';
    update();
  });
  const tabBar = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Caption for' });
  const update = (): void => {
    const { length, hashtags } = captionStats(area.value);
    count.textContent = `${length} / ${MAX_CAPTION_LENGTH} characters · ${hashtags} / ${MAX_HASHTAGS} hashtags`;
    count.classList.toggle('is-error', captionProblem(area.value) !== null);
    if (tab === 'main') {
      hint.textContent = targets.length > 1 ? 'Goes to every channel that has no caption of its own.' : '';
    } else {
      hint.textContent = `${own.has(tab) ? `This is the ${platformLabel(tab)} caption.` : `${platformLabel(tab)} uses the main caption until you change it here.`} ${PLATFORM_HINTS[tab]}`;
    }
    useMain.hidden = tab === 'main' || !own.has(tab);
    for (const element of tabBar.querySelectorAll<HTMLButtonElement>('button')) {
      const on = element.dataset['tab'] === tab;
      element.classList.toggle('tab-on', on);
      element.setAttribute('aria-selected', String(on));
    }
  };
  const remember = (): void => {
    texts[tab] = area.value;
    if (tab !== 'main') {
      if (area.value.trim() !== (texts['main'] ?? '').trim() && area.value.trim() !== '') own.add(tab);
      else own.delete(tab);
    }
  };
  const showTab = (next: 'main' | Platform): void => {
    remember();
    tab = next;
    area.value = texts[next] ?? texts['main'] ?? '';
    update();
  };
  area.addEventListener('input', () => {
    remember();
    update();
  });
  if (targets.length > 1) {
    for (const key of ['main', ...targets] as const) {
      const tabButton = button(key === 'main' ? 'Main' : platformLabel(key), 'tab', () => showTab(key));
      tabButton.dataset['tab'] = key;
      tabButton.setAttribute('role', 'tab');
      tabBar.append(tabButton);
    }
  }
  update();

  const run = async (work: () => Promise<string | null>, mode: 'view' | 'edit'): Promise<void> => {
    busy(true);
    show('Saving…', false);
    const problem = await work();
    if (problem) {
      show(problem, true);
      busy(false);
      return;
    }
    await reopenAfterChange(post.id, mode);
  };

  const save = button('Save caption', 'btn btn-primary', () => {
    remember();
    const main = texts['main'] ?? '';
    const mainProblem = captionProblem(main);
    if (mainProblem) return show(mainProblem, true);
    // Only what changed is sent: the main caption, and each platform that got, changed or lost a caption of its own.
    const patch: Record<string, { caption: string | null }> = {};
    for (const platform of targets) {
      const saved = post.variants[platform]?.caption;
      if (own.has(platform)) {
        const text = texts[platform] ?? '';
        const problem = captionProblem(text);
        if (problem) return show(`${platformLabel(platform)}: ${problem}`, true);
        if (text !== saved) patch[platform] = { caption: text };
      } else if (saved !== undefined) {
        patch[platform] = { caption: null };
      }
    }
    const mainChanged = main !== post.caption;
    if (!mainChanged && Object.keys(patch).length === 0) return show('Nothing has changed.', true);
    void run(async () => {
      if (mainChanged) {
        const problem = await sendEdit(post, 'caption', JSON.stringify({ caption: main }), 'application/json');
        if (problem) return problem;
      }
      return Object.keys(patch).length > 0 ? sendEdit(post, 'variants', JSON.stringify({ variants: patch }), 'application/json') : null;
    }, 'view');
  });
  buttons.push(save);

  const file = h('input', { type: 'file', accept: 'image/jpeg', class: 'visually-hidden', id: 'picture-input' });
  file.addEventListener('change', () => {
    const chosen = file.files?.[0];
    file.value = '';
    if (!chosen) return;
    if (chosen.type !== 'image/jpeg') return show('Choose a JPG picture.', true);
    if (chosen.size > MAX_PICTURE_BYTES) return show('That picture is over 4 MB. Choose a smaller one.', true);
    void run(() => sendEdit(post, 'image', chosen, 'image/jpeg'), 'edit');
  });
  const pick = button('Replace picture', 'btn', () => file.click());
  buttons.push(pick);

  const revert = post.edited
    ? button('Revert to original', 'btn btn-quiet', () => {
        if (confirm('Discard your changes to this post and go back to the original?')) void run(() => sendEdit(post, 'revert'), 'view');
      })
    : null;
  if (revert) buttons.push(revert);
  const cancel = button('Cancel', 'btn btn-quiet', () => openDetail(post, 'view'));
  buttons.push(cancel);

  // When it goes out: a day and a time, for a planned post as well as one made by hand.
  const day = h('input', { type: 'date', class: 'schedule-input', id: 'move-day', min: today(), max: addDays(today(), MAX_DAYS_AHEAD) });
  day.value = dayKeyOf(post.date);
  const time = h('input', { type: 'time', class: 'schedule-input', id: 'move-time' });
  time.value = dropTime(post, null);
  const move = button('Move post', 'btn', () => {
    if (!day.value || !time.value) return show('Choose a day and a time.', true);
    const unchanged = day.value === dayKeyOf(post.date) && time.value === dropTime(post, null);
    if (unchanged) return show('That is when it already goes out.', true);
    void run(() => sendEdit(post, 'move', JSON.stringify({ day: day.value, time: time.value }), 'application/json'), 'edit');
  });
  buttons.push(day, time, move);
  const schedule = h(
    'div',
    { class: 'schedule' },
    h('h3', {}, 'When it goes out'),
    h(
      'div',
      { class: 'schedule-row' },
      h('label', { for: 'move-day' }, 'Day'),
      day,
      h('label', { for: 'move-time' }, 'Time'),
      time,
      move,
    ),
    h('p', { class: 'muted' }, post.manual ? 'India time. It goes out within a few minutes of the time you choose.' : 'India time. It goes out within a few minutes of the time you choose. Only one planned post a day is kept, so a day that already has one is not offered.'),
  );

  // Skipping and deleting are here too, so everything for one post is in one place.
  const skip = post.state === 'skipped' ? button('Undo skip', 'btn btn-quiet', () => void skipPost(post, false)) : button('Skip this post', 'btn btn-quiet', () => void skipPost(post, true));
  const remove = post.manual ? button('Delete post', 'btn btn-quiet btn-danger', () => void deleteManualPost(post)) : null;
  buttons.push(skip);
  if (remove) buttons.push(remove);

  return h(
    'div',
    { class: 'edit-panel' },
    schedule,
    h('h3', {}, 'Caption'),
    targets.length > 1 ? h('p', { class: 'muted' }, 'Write one caption for everything, or give a channel its own: Instagram short, LinkedIn a little longer.') : null,
    tabBar,
    area,
    count,
    hint,
    useMain,
    h('p', { class: 'muted' }, 'The pictures must be square JPG, up to 4 MB. Changes go out at the scheduled time.'),
    h('div', { class: 'actions' }, save, pick, file, revert, cancel),
    h('div', { class: 'actions actions-more' }, skip, remove),
    message,
  );
}

/** The channels a hand-made post goes to, by name. */
function channelNames(post: StatusPost): string {
  const names = (post.channels ?? []).map((id) => {
    if (id === 'instagram') return 'Instagram';
    const channel = state.data?.channels.find((c) => c.id === id);
    return channel ? `${platformLabel(channel.platform)} · ${channel.account ?? ''}`.replace(/ · $/, '') : id;
  });
  return names.join(', ');
}

function openDetail(post: StatusPost, mode: 'view' | 'edit' = post.editable ? 'edit' : 'view'): void {
  const source = pictureOf(post);
  const link = safeHttpsUrl(post.permalink);
  const editing = mode === 'edit' && post.editable;
  dialog.replaceChildren(
    h(
      'div',
      { class: 'dialog-inner' },
      h(
        'div',
        { class: 'dialog-head' },
        h('div', { class: 'dialog-title' }, avatar(channelOf(post), post.brand), h('h2', {}, `${brandLabel(post.brand)} · ${platformLabel(post.platform)}`)),
        button('Close', 'btn btn-quiet', () => dialog.close()),
      ),
      h(
        'div',
        { class: 'dialog-body' },
        source
          ? h('img', { class: 'poster', src: source, alt: `Poster for the ${brandLabel(post.brand)} post of ${formatDateTime(post.date)}`, referrerpolicy: 'no-referrer' })
          : h('div', { class: 'poster thumb-empty' }, 'The poster is no longer stored'),
        h(
          'div',
          { class: 'detail' },
          h('div', { class: 'pills' }, pill(post.state), editedTag(post)),
          h('p', { class: 'muted' }, STATE_HELP[post.state]),
          field('Scheduled for', formatDateTime(post.date)),
          post.manual ? field('Added by hand', post.channels ? `Goes to ${channelNames(post)}` : 'Goes to every channel') : null,
          post.publishedAt ? field('Published', formatDateTime(post.publishedAt)) : null,
          ...post.crossposts.map((c) => {
            const link = safeHttpsUrl(c.permalink);
            return h(
              'div',
              { class: 'field' },
              h('span', { class: 'field-label' }, `${platformLabel(c.platform)} · ${c.account}`),
              link ? h('a', { href: link, target: '_blank', rel: 'noopener noreferrer' }, `${stateLabel(c.state)} · view`) : h('span', {}, stateLabel(c.state)),
            );
          }),
          link ? h('a', { class: 'btn btn-primary', href: link, target: '_blank', rel: 'noopener noreferrer' }, `View on ${platformLabel(post.platform)}`) : null,
          editing
            ? editPanel(post)
            : h(
                'div',
                { class: 'view-panel' },
                post.editable ? button('Edit post', 'btn btn-primary', () => openDetail(post, 'edit')) : null,
                post.editable && post.manual ? button('Delete post', 'btn btn-quiet btn-danger', () => void deleteManualPost(post)) : null,
                post.editable && post.state === 'skipped' ? button('Undo skip', 'btn', () => void skipPost(post, false)) : null,
                post.editable && (post.state === 'scheduled' || post.state === 'paused') ? button('Skip this post', 'btn btn-quiet', () => void skipPost(post, true)) : null,
                h('h3', {}, 'Caption'),
                h('p', { class: 'caption' }, post.caption),
                ...platformsOf(post).flatMap((platform) => {
                  const own = post.variants[platform]?.caption;
                  return own === undefined ? [] : [h('h3', {}, `${platformLabel(platform)} caption`), h('p', { class: 'caption' }, own)];
                }),
              ),
        ),
      ),
    ),
  );
  if (!dialog.open) dialog.showModal();
}

function banner(kind: 'warn' | 'error', message: string): HTMLElement {
  return h('div', { class: `banner banner-${kind}`, role: 'alert' }, message);
}

/** Warnings the person has dismissed, kept in this browser. A warning comes back when its words change (a new problem, a different count). */
const DISMISSED_KEY = 'dismissed-banners';
function dismissedBanners(): Set<string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}
function saveDismissed(keys: Set<string>): void {
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify([...keys].slice(-100)));
  } catch {
    /* the warning is hidden for this visit only */
  }
}
let showDismissed = false;

function banners(): HTMLElement[] {
  const out: HTMLElement[] = [];
  if (state.notice) {
    out.push(
      h(
        'div',
        { class: `banner banner-${state.notice.kind} banner-notice`, role: 'status' },
        h('span', {}, state.notice.text),
        button('Dismiss', 'btn btn-quiet banner-dismiss', () => {
          state.notice = null;
          render();
        }),
      ),
    );
  }
  if (state.error) {
    const since = state.loadedAt ? ` Showing what was loaded at ${formatTime(state.loadedAt)}.` : '';
    out.push(banner('warn', `Could not refresh: ${shorten(state.error, 200)}.${since}`));
  }
  const data = state.data;
  if (!data) return out;
  if (data.pauses.all) {
    out.push(
      h(
        'div',
        { class: 'banner banner-warn banner-notice', role: 'status' },
        h('span', {}, 'Everything is paused. Nothing is being sent for any client.'),
        button('Resume everything', 'btn banner-dismiss', () => void setPause('all', null, false)),
      ),
    );
  }
  const warnings: string[] = [];
  for (const channel of data.channels) {
    if (channel.ok) continue;
    const who = channel.account ? ` (${channel.account})` : '';
    warnings.push(`${platformLabel(channel.platform)}${who} connection problem: ${shorten(channel.error ?? 'unknown error', 220)}. Posting may fail until this is fixed.`);
  }
  const missed = data.posts.filter((p) => p.state === 'missed').length;
  if (missed) warnings.push(`${missed} post${missed === 1 ? ' was' : 's were'} missed. Open it to see the details.`);
  const dismissed = dismissedBanners();
  let hidden = 0;
  for (const text of warnings) {
    if (dismissed.has(text) && !showDismissed) {
      hidden += 1;
      continue;
    }
    out.push(
      h(
        'div',
        { class: 'banner banner-error banner-notice', role: 'status' },
        h('span', {}, text),
        button('Dismiss', 'btn btn-quiet banner-dismiss', () => {
          saveDismissed(new Set([...dismissedBanners(), text]));
          render();
        }),
      ),
    );
  }
  if (hidden > 0 || (showDismissed && warnings.some((w) => dismissed.has(w)))) {
    out.push(
      h(
        'p',
        { class: 'muted' },
        showDismissed ? 'Showing the notices you dismissed. ' : `${hidden} dismissed notice${hidden === 1 ? '' : 's'} hidden. `,
        button(showDismissed ? 'Hide them again' : 'Show them', 'link-button', () => {
          showDismissed = !showDismissed;
          render();
        }),
      ),
    );
  }
  return out;
}

/** One Add channel button under the list: it opens the window with every channel type, Facebook among them. */
function addChannelButton(): HTMLElement {
  return button([icon('plus'), 'Add channel'], 'btn add-channel', () => openPicker(state.calendarClient));
}

function channelsPanel(): HTMLElement {
  const channels = (state.data?.channels ?? []).filter((c) => !state.calendarClient || c.brands.includes(state.calendarClient));
  const entry = (channel: ChannelHealth): HTMLElement => {
    const key = channelKey(channel);
    const on = state.channel === key;
    const item = h(
      'button',
      { type: 'button', class: `channel${on ? ' channel-on' : ''}`, 'aria-pressed': String(on) },
      avatar(channel, '?'),
      h(
        'span',
        { class: 'channel-text' },
        h('span', { class: 'channel-name' }, channelName(channel)),
        h('span', { class: 'channel-sub' }, `${platformLabel(channel.platform)} · ${channel.brands.map(brandLabel).join(', ')}${channel.paused ? ' · Paused' : ''}`),
      ),
      channel.ok ? null : statusMark(false),
    );
    item.addEventListener('click', () => {
      // Choosing the channel that is already chosen shows every channel again.
      state.channel = on ? null : key;
      savePrefs();
      render();
    });
    return item;
  };

  const selected = channels.find((c) => channelKey(c) === state.channel);
  const runway = (state.data?.runway ?? []).filter((r) => !selected || selected.brands.includes(r.brand));

  return h(
    'aside',
    { class: 'channels', 'aria-label': 'Channels' },
    h('h2', { class: 'panel-title' }, 'Channels'),
    h('div', { class: 'channel-list' }, ...channels.map(entry)),
    addChannelButton(),
    ...runway.map((r) =>
      h(
        'p',
        { class: `runway${r.postsLeft <= 7 ? ' runway-low' : ''}` },
        `${brandLabel(r.brand)}: ${r.postsLeft} day${r.postsLeft === 1 ? '' : 's'} of posts booked`,
      ),
    ),
  );
}

function jumpTo(day: string): void {
  state.cursor = day;
  state.gridScroll = null;
  render();
}

function navigate(delta: number): void {
  const next = state.view === 'month' ? addMonths(state.cursor, delta) : addDays(state.cursor, delta * (state.view === 'day' ? 1 : 7));
  jumpTo(next);
}

function periodLabel(): string {
  if (state.view === 'month') return formatMonth(state.cursor);
  if (state.view === 'week') {
    const days = weekDays(state.cursor);
    return `${formatDayHeader(days[0] ?? state.cursor)} - ${formatDayHeader(days[6] ?? state.cursor)}`;
  }
  if (state.view === 'day') return formatDayHeader(state.cursor);
  return 'All posts';
}

function toolbar(): HTMLElement {
  const showNav = state.view !== 'list';
  const nav = h(
    'div',
    { class: 'nav' },
    showNav ? button(icon('left'), 'btn btn-icon', () => navigate(-1), 'Previous') : null,
    h('span', { class: 'period', 'aria-live': 'polite' }, periodLabel()),
    showNav ? button(icon('right'), 'btn btn-icon', () => navigate(1), 'Next') : null,
    showNav ? button('Today', 'btn', () => jumpTo(today())) : null,
  );

  const views: Array<[View, string]> = [['day', 'Day'], ['week', 'Week'], ['month', 'Month']];
  const tabs = h('div', { class: 'tabs', role: 'group', 'aria-label': 'Period' });
  for (const [view, label] of views) {
    const tab = button(label, `tab${state.view === view ? ' tab-on' : ''}`, () => {
      state.view = view;
      state.gridScroll = null;
      savePrefs();
      render();
    });
    tab.setAttribute('aria-pressed', String(state.view === view));
    tabs.append(tab);
  }
  const mode = h(
    'div',
    { class: 'modes', role: 'group', 'aria-label': 'Layout' },
    button(icon('calendar'), `mode${state.view !== 'list' ? ' mode-on' : ''}`, () => {
      state.view = state.view === 'list' ? 'week' : state.view;
      state.gridScroll = null;
      savePrefs();
      render();
    }, 'Calendar'),
    button(icon('list'), `mode${state.view === 'list' ? ' mode-on' : ''}`, () => {
      state.view = 'list';
      savePrefs();
      render();
    }, 'List'),
  );
  return h('div', { class: 'toolbar' }, nav, h('div', { class: 'toolbar-right' }, state.view === 'list' ? null : tabs, mode));
}

/** Hourly grid for one day or a whole week, with a pink line at the current time. */
function timeGrid(days: string[]): HTMLElement {
  const groups = groupByDay(visiblePosts());
  const nowKey = today();
  const nowHour = hourOf(Date.now());
  const large = days.length === 1;

  const head = h(
    'div',
    { class: 'thead' },
    h('div', { class: 'corner' }),
    ...days.map((day) =>
      h(
        'div',
        { class: `thday${day === nowKey ? ' thday-today' : ''}` },
        h('span', { class: 'thday-name' }, weekdayName(day)),
        h('span', { class: 'thday-date' }, `${day === nowKey ? '● ' : ''}${formatDayHeader(day)}`),
      ),
    ),
  );

  const body = h('div', { class: 'tbody' });
  for (const hour of HOURS) {
    const isNow = hour === nowHour;
    const row = h('div', { class: 'trow' }, h('div', { class: `tlabel${isNow ? ' tlabel-now' : ''}` }, isNow ? h('span', { class: 'now-chip' }, formatTime(Date.now())) : formatHourLabel(hour)));
    for (const day of days) {
      const posts = (groups.get(day) ?? []).filter((p) => hourOf(p.date) === hour);
      const past = day < nowKey || (day === nowKey && hour < nowHour);
      const cell = h('div', { class: `tcell${past ? ' tcell-past' : ''}`, role: 'gridcell', 'data-drop-day': day, 'data-drop-hour': String(hour) }, ...posts.map((p) => slotPost(p, large)));
      if (day === nowKey && isNow) {
        const line = h('span', { class: 'nowline', 'aria-hidden': 'true' });
        line.style.setProperty('--at', `${(minuteOf(Date.now()) / 60) * 100}%`);
        cell.append(line);
      }
      row.append(cell);
    }
    body.append(row);
  }
  return h('div', { class: `tgrid cols-${days.length}`, role: 'grid' }, head, body);
}

/** Small screens: each day as a heading with its posts below, instead of the hourly grid. */
function stackedDays(days: string[]): HTMLElement {
  const groups = groupByDay(visiblePosts());
  const now = today();
  return h(
    'div',
    { class: 'stack' },
    ...days.map((day) => {
      const cards = (groups.get(day) ?? []).map(postCard);
      return h(
        'section',
        { class: 'list-day', 'aria-label': formatDayLabel(day) },
        h('h3', { class: 'day-head' }, formatDayLabel(day), day === now ? h('span', { class: 'today-tag' }, 'Today') : null),
        ...(cards.length ? cards : [h('p', { class: 'empty' }, 'No posts')]),
      );
    }),
  );
}

function monthView(): HTMLElement {
  const groups = groupByDay(visiblePosts());
  const now = today();
  const month = monthOf(state.cursor);
  const heads = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((day) =>
    h('div', { class: 'mhead' }, h('span', { class: 'mhead-long' }, day), h('span', { class: 'mhead-short' }, day.slice(0, 3))),
  );
  const cells = monthGrid(state.cursor)
    .flat()
    .map((day) => {
      const posts = groups.get(day) ?? [];
      const more = posts.length - MONTH_CHIPS_PER_DAY;
      const classes = ['mcell', day < now ? 'mcell-past' : '', monthOf(day) !== month ? 'mcell-out' : ''].filter(Boolean).join(' ');
      return h(
        'div',
        { class: classes, 'data-drop-day': day },
        h('div', { class: `mnum${day === now ? ' mnum-today' : ''}` }, String(Number(day.slice(8)))),
        ...posts.slice(0, MONTH_CHIPS_PER_DAY).map(monthChip),
        more > 0 ? button(`+${more} more`, 'more', () => { state.view = 'day'; jumpTo(day); }) : null,
      );
    });
  return h('div', { class: 'month' }, ...heads, ...cells);
}

function listView(): HTMLElement {
  const groups = groupByDay(visiblePosts());
  const cutoff = addDays(today(), -LIST_DAYS_BACK);
  const days = [...groups.keys()].filter((day) => state.showEarlier || day >= cutoff);
  const hidden = groups.size - days.length;
  const now = today();
  return h(
    'div',
    { class: 'list' },
    hidden > 0 ? button(`Show ${hidden} earlier day${hidden === 1 ? '' : 's'}`, 'btn', () => { state.showEarlier = true; render(); }) : null,
    ...days.map((day) =>
      h(
        'section',
        { class: 'list-day' },
        h('h3', { class: 'day-head' }, formatDayLabel(day), day === now ? h('span', { class: 'today-tag' }, 'Today') : null),
        ...(groups.get(day) ?? []).map(postCard),
      ),
    ),
    days.length === 0 ? h('p', { class: 'empty' }, 'No posts yet') : null,
  );
}

function calendarBody(): HTMLElement {
  if (!state.data) return h('p', { class: 'empty' }, state.error ? 'Nothing to show yet.' : 'Loading…');
  if (state.view === 'month') return monthView();
  if (state.view === 'list') return listView();
  const days = state.view === 'day' ? [state.cursor] : weekDays(state.cursor);
  return narrow.matches ? stackedDays(days) : timeGrid(days);
}

function go(route: Route): void {
  state.notice = null; // a message about the last action is not about the next screen
  const hash = routeHash(route);
  if (location.hash === hash) {
    state.route = route;
    render();
  } else {
    location.hash = hash; // the hashchange listener updates the route and redraws
  }
}

/** The page a route belongs to, for the menu: a client's folder counts as Clients. */
const sectionOf = (route: Route): 'clients' | 'calendar' | 'review' | 'inbox' | 'whatsapp' | 'help' => (route.page === 'client' ? 'clients' : route.page);

function rail(): HTMLElement {
  const section = sectionOf(state.route);
  const item = (name: 'clients' | 'calendar' | 'review' | 'inbox' | 'whatsapp' | 'help', iconName: string | SVGSVGElement, label: string): HTMLElement => {
    const route: Route = name === 'help' ? { page: 'help', channel: 'facebook' } : name === 'inbox' ? { page: 'inbox', brand: null } : name === 'whatsapp' ? { page: 'whatsapp', section: 'dashboard', brand: null } : { page: name };
    return button([typeof iconName === 'string' ? icon(iconName) : iconName, h('span', {}, label)], `rail-item rail-button${section === name ? ' rail-on' : ''}`, () => go(route), label);
  };
  return h(
    'nav',
    { class: 'rail', 'aria-label': 'Main' },
    h('div', { class: 'logo', 'aria-hidden': 'true' }, h('img', { src: '/logo.svg', alt: '', width: '44', height: '44' })),
    item('clients', 'folder', 'Clients'),
    item('calendar', 'calendar', 'Calendar'),
    item('review', 'review', 'Review'),
    item('inbox', inboxIcon(), 'Inbox'),
    item('whatsapp', whatsappIcon(), 'WhatsApp'),
    h('span', { class: 'rail-spacer' }),
    item('help', 'help', 'Help'),
    button([icon('logout'), h('span', {}, 'Sign out')], 'rail-item rail-button', () => void signOut(), 'Sign out'),
  );
}

const TITLES = { clients: 'Clients', client: 'Clients', calendar: 'Calendar', review: 'Review posters', inbox: 'Inbox', whatsapp: 'WhatsApp', help: 'Help · Connect a channel' } as const;

function clientPicker(): HTMLElement {
  const clients = summarizeClients(state.data ?? { generatedAt: '', pauses: NO_PAUSES, channels: [], posts: [], runway: [], costs: [] }, Date.now());
  const select = dropdown([{ value: '', label: 'All clients' }, ...clients.map((c) => clientOption(c.brand, c.label))], state.calendarClient ?? '', 'Client');
  select.addEventListener('change', () => {
    state.calendarClient = select.value || null;
    state.channel = null;
    render();
  });
  return select;
}

function panelHeader(): HTMLElement {
  const status = state.loadedAt ? `Updated ${formatTime(state.loadedAt)}` : 'Loading…';
  const dark = currentTheme() === 'dark';
  return h(
    'header',
    { class: 'panel-head' },
    h('h1', {}, TITLES[state.route.page]),
    h(
      'div',
      { class: 'head-tools' },
      state.route.page === 'calendar' ? clientPicker() : null,
      h('span', { class: 'muted status' }, status),
      button(icon('refresh'), `btn btn-icon${state.loading ? ' spinning' : ''}`, () => void load(), 'Refresh', state.loading),
      button(icon(dark ? 'sun' : 'moon'), 'btn btn-icon', () => { setTheme(dark ? 'light' : 'dark'); render(); }, dark ? 'Switch to light theme' : 'Switch to dark theme'),
      button(icon('logout'), 'btn btn-icon only-narrow', () => void signOut(), 'Sign out'),
    ),
  );
}

/** Pauses or resumes everything, one client or one channel, then reloads the feed so the page shows it at once. */
async function setPause(scope: 'all' | 'brand' | 'channel', id: string | null, paused: boolean): Promise<void> {
  const label = summarizeClients(state.data ?? { generatedAt: '', pauses: NO_PAUSES, channels: [], posts: [], runway: [], costs: [] }, Date.now()).find((c) => c.brand === id)?.label;
  const what = scope === 'all' ? 'everything' : scope === 'brand' ? (label ?? brandLabel(id ?? '')) : 'this channel';
  if (paused && scope === 'all' && !confirm('Pause everything? Nothing will be sent for any client until you resume. Posts whose time comes in the meantime are skipped, not sent late.')) return;
  try {
    const response = await fetch('/api/pause', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope, ...(id === null ? {} : { id }), paused }),
    });
    if (response.status === 401) return void location.replace('/login');
    const body: unknown = await response.json().catch(() => null);
    state.notice = response.ok
      ? { kind: 'ok', text: paused ? `Paused ${what}. Nothing is sent there until you resume it.` : `Resumed ${what}.` }
      : { kind: 'warn', text: messageOf(body) ?? `Could not ${paused ? 'pause' : 'resume'} (${response.status}).` };
  } catch (error) {
    state.notice = { kind: 'warn', text: error instanceof Error ? error.message : String(error) };
  }
  await load();
}

/** Skips a post (it stays on the calendar but is never sent) or brings it back, then shows it again. */
async function skipPost(post: StatusPost, skip: boolean): Promise<void> {
  const problem = await sendEdit(post, skip ? 'skip' : 'unskip');
  if (problem) {
    state.notice = { kind: 'warn', text: problem };
    await load();
    dialog.close();
    return;
  }
  state.notice = { kind: 'ok', text: skip ? 'Post skipped. It will not be sent. You can undo that from the post until its time comes.' : 'Post brought back. It will go out at its time.' };
  await reopenAfterChange(post.id, 'view');
}

/** Removes a Facebook Page, LinkedIn profile or client Instagram account from a client after asking, then reloads the feed. */
async function disconnect(channel: ChannelHealth): Promise<void> {
  if (!channel.id) return;
  const name = channel.account ?? 'this channel';
  if (!confirm(`Disconnect ${name}? New posts will stop going to it. You can connect it again later.`)) return;
  try {
    const response = await fetch(`/api/disconnect?id=${encodeURIComponent(channel.id)}`, { method: 'POST', credentials: 'same-origin' });
    if (response.status === 401) return void location.replace('/login');
    const body: unknown = await response.json().catch(() => null);
    state.notice = response.ok ? { kind: 'ok', text: `${name} was disconnected.` } : { kind: 'warn', text: messageOf(body) ?? `Could not disconnect (${response.status}).` };
  } catch (error) {
    state.notice = { kind: 'warn', text: error instanceof Error ? error.message : String(error) };
  }
  await load();
}

/** Changes a client's paid-ads connection without a new login (ad account, Page, WhatsApp confirmation); resolves to an explanation when it could not be saved. */
async function chooseAds(client: ClientSummary, choice: { adAccountId?: string; pageId?: string; whatsappConfirmed?: boolean }): Promise<string | null> {
  try {
    const response = await fetch('/api/ads-manage', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brand: client.brand, action: 'choose', ...choice }) });
    if (response.status === 401) {
      location.replace('/login');
      return 'You were signed out.';
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) return messageOf(body) ?? `The server answered ${response.status}`;
    await load();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Does one thing to a campaign or to the paid-ads settings (the server says what is allowed); resolves to an explanation when it did not work. */
async function adsAct(payload: Record<string, unknown>): Promise<string | null> {
  try {
    const response = await fetch('/api/ads-campaigns', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    if (response.status === 401) {
      location.replace('/login');
      return 'You were signed out.';
    }
    const body: unknown = await response.json().catch(() => null);
    // A failed send or switch-on has already changed the campaign (it may now be on Meta, or stopped with a reason), so the page is refreshed either way.
    await load();
    if (!response.ok) return messageOf(body) ?? `The server answered ${response.status}`;
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Saves a picture for one ad of a campaign; resolves to an explanation when it did not work. */
async function uploadAdPicture(brand: string, id: string, adId: string, file: File): Promise<string | null> {
  try {
    const response = await fetch(`/api/ads-picture?brand=${encodeURIComponent(brand)}&id=${encodeURIComponent(id)}&ad=${encodeURIComponent(adId)}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'image/jpeg' }, body: file });
    if (response.status === 401) {
      location.replace('/login');
      return 'You were signed out.';
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) return messageOf(body) ?? `The server answered ${response.status}`;
    await load();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Deletes the saved paid-ads login for a client after asking; the client can also remove the app in Facebook's settings. */
async function disconnectAds(client: ClientSummary): Promise<void> {
  if (!confirm(`Disconnect paid ads for ${client.label}? Our saved login is deleted. Nothing posted or planned is affected. You can connect again later.`)) return;
  try {
    const response = await fetch('/api/ads-manage', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brand: client.brand, action: 'disconnect' }) });
    if (response.status === 401) return void location.replace('/login');
    const body: unknown = await response.json().catch(() => null);
    state.notice = response.ok ? { kind: 'ok', text: 'Paid ads were disconnected.' } : { kind: 'warn', text: messageOf(body) ?? `Could not disconnect (${response.status}).` };
  } catch (error) {
    state.notice = { kind: 'warn', text: error instanceof Error ? error.message : String(error) };
  }
  await load();
}

/** Opens the Add channel window; with no client chosen it asks which one the channel is for. */
function openPicker(brand: string | null): void {
  const clients = summarizeClients(state.data ?? { generatedAt: '', pauses: NO_PAUSES, channels: [], posts: [], runway: [], costs: [] }, Date.now()).map((c) => ({ brand: c.brand, label: c.label }));
  const connected: Record<string, Platform[]> = {};
  for (const channel of state.data?.channels ?? []) for (const b of channel.brands) (connected[b] ??= []).push(channel.platform);
  const adsBrands = new Set((state.data?.ads ?? []).map((a) => a.brand));
  picker.replaceChildren(channelPicker(brand, clients, connected, clientsContext, () => picker.close(), adsBrands));
  picker.showModal();
}

/** Saves a hand-made post: the picture first, then the post that points to it. */
async function submitNewPost(post: { brand: string; day: string; time: string; caption: string; picture: File; channels: string[] }): Promise<string | null> {
  const call = async (query: string, body: BodyInit, contentType: string): Promise<{ answer: Record<string, unknown> | null; problem: string | null }> => {
    try {
      const response = await fetch(`/api/manual?${query}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': contentType }, body });
      if (response.status === 401) {
        location.replace('/login');
        return { answer: null, problem: 'You were signed out.' };
      }
      const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      return response.ok ? { answer, problem: null } : { answer, problem: messageOf(answer) ?? `The server answered ${response.status}` };
    } catch (error) {
      return { answer: null, problem: error instanceof Error ? error.message : String(error) };
    }
  };
  const uploaded = await call('action=image', post.picture, 'image/jpeg');
  const imageKey = uploaded.answer?.['imageKey'];
  if (uploaded.problem || typeof imageKey !== 'string') return uploaded.problem ?? 'The picture could not be saved.';
  const created = await call('action=create', JSON.stringify({ brand: post.brand, day: post.day, time: post.time, caption: post.caption, imageKey, channels: post.channels }), 'application/json');
  if (created.problem) return created.problem;
  picker.close();
  state.notice = { kind: 'ok', text: `Post scheduled for ${post.day} at ${post.time} India time. It shows under Next posts.` };
  await load();
  return null;
}

/** The client whose "make posters from the website" form should be open the next time its page is drawn (set by the New post window). */
let planFormFor: string | null = null;

/** Opens the New post window; `channel` is ticked in advance. */
function openNewPost(brand: string | null, channel: string | null): void {
  const data = state.data ?? { generatedAt: '', pauses: NO_PAUSES, channels: [], posts: [], runway: [], costs: [] };
  const clients = summarizeClients(data, Date.now()).map((c) => ({ brand: c.brand, label: c.label, website: Boolean(c.added && c.website) }));
  picker.replaceChildren(newPostForm(brand, channel, {
    clients,
    channels: data.channels,
    submit: submitNewPost,
    fromWebsite: (target) => {
      picker.close();
      planFormFor = target;
      go({ page: 'client', brand: target, tab: 'channels' });
    },
    close: () => picker.close(),
  }));
  picker.showModal();
}

/** Adds a client, then opens its page so the channels can be connected. */
async function submitNewClient(name: string, website: string, plan: Record<string, unknown> | null, requireAuthenticLogo: boolean, storeLink?: string): Promise<string | null> {
  try {
    const response = await fetch('/api/clients?action=add', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, ...(website ? { website } : {}), ...(website && plan ? { plan } : {}), ...(website && plan && requireAuthenticLogo ? { requireAuthenticLogo: true } : {}) }) });
    if (response.status === 401) {
      location.replace('/login');
      return 'You were signed out.';
    }
    const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok || typeof answer?.['brand'] !== 'string') return messageOf(answer) ?? `The server answered ${response.status}`;
    picker.close();
    // A store address is not the client's website: it only fills in the Store products box on the client's page.
    if (storeLink) rememberStoreLink(answer['brand'], storeLink);
    state.notice = { kind: 'ok', text: plan ? 'Client added. The posters are being made from the website; they will appear in Review for you to approve. Connect their channels next.' : 'Client added. Connect their channels next.' };
    await load();
    go({ page: 'client', brand: answer['brand'], tab: 'channels' });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function openAddClient(): void {
  picker.replaceChildren(addClientForm({ submit: submitNewClient, close: () => picker.close() }));
  picker.showModal();
}

/** Saves the website of a client added in the dashboard (empty clears it). Resolves to an explanation when it could not be saved. */
/** A client's comments, read through the dashboard's server (which holds the secrets). */
async function loadInbox(brand: string): Promise<InboxData> {
  const response = await fetch(`/api/inbox?${new URLSearchParams({ brand, status: 'all' })}`, { credentials: 'same-origin', cache: 'no-store' });
  if (response.status === 401) throw new Error('You were signed out. Reload the page and sign in again.');
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? 'The comments could not be loaded.');
  return body as unknown as InboxData;
}

/** Answers, closes, assigns or notes a message; resolves to an explanation when it could not be done. */
async function actInbox(command: { id: string; action: string; text?: string; assignee?: string | null }): Promise<string | null> {
  const by = (() => { try { return localStorage.getItem('inbox-name'); } catch { return null; } })() ?? 'Team';
  try {
    const response = await fetch('/api/inbox', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...command, by }) });
    if (response.ok) return null;
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    return response.status === 401 ? 'You were signed out. Reload the page and sign in again.' : (body.error ?? 'That could not be done.');
  } catch {
    return 'The dashboard could not be reached. Try again.';
  }
}

/** One client's WhatsApp conversations, read through the dashboard's server (which holds the secrets); with `check` Meta is asked about its number too. */
async function loadWhatsApp(brand: string, check: boolean): Promise<WhatsAppData> {
  const response = await fetch(`/api/whatsapp?brand=${encodeURIComponent(brand)}${check ? '&check=1' : ''}`, { credentials: 'same-origin', cache: 'no-store' });
  if (response.status === 401) throw new Error('You were signed out. Reload the page and sign in again.');
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? 'WhatsApp could not be loaded.');
  // The dashboard's server has already read the publisher's answer strictly (api/whatsapp.ts), so this is the shape the screen expects.
  return body as unknown as WhatsAppData;
}

/** Sends a free-form WhatsApp reply from a client's number; resolves to an explanation when it could not be sent. */
async function sendWhatsApp(brand: string, to: string, text: string): Promise<string | null> {
  try {
    const response = await fetch('/api/whatsapp', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brand, to, text }) });
    if (response.ok) return null;
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    return response.status === 401 ? 'You were signed out. Reload the page and sign in again.' : (body.error ?? 'The reply could not be sent.');
  } catch {
    return 'The dashboard could not be reached. Try again.';
  }
}

/** One client's contacts, templates, campaigns, sequences and flows, read through the dashboard's server. */
async function loadWhatsAppCrm(brand: string): Promise<CrmData> {
  const response = await fetch(`/api/whatsapp-crm?brand=${encodeURIComponent(brand)}`, { credentials: 'same-origin', cache: 'no-store' });
  if (response.status === 401) throw new Error('You were signed out. Reload the page and sign in again.');
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? 'WhatsApp could not be loaded.');
  // The dashboard's server has already read the publisher's answer strictly (api/whatsapp-crm.ts).
  return body as unknown as CrmData;
}

/** Changes a client's customer book or talks to WhatsApp for it; resolves to the facts the server gave back, or to the reason it could not be done. */
async function actWhatsAppCrm(brand: string, action: string, payload: Record<string, unknown>): Promise<Record<string, unknown> | string> {
  try {
    const response = await fetch('/api/whatsapp-crm', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...payload, brand, action }) });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.ok) return body;
    return response.status === 401 ? 'You were signed out. Reload the page and sign in again.' : typeof body['error'] === 'string' ? body['error'] : 'That could not be done.';
  } catch {
    return 'The dashboard could not be reached. Try again.';
  }
}

/** Resolves, reopens or assigns a WhatsApp conversation, changes the saved replies or a client's number; resolves to an explanation when it could not be done. */
async function actWhatsApp(brand: string, command: WhatsAppCommand): Promise<string | null> {
  try {
    const response = await fetch('/api/whatsapp', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brand, ...command }) });
    if (response.ok) return null;
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    return response.status === 401 ? 'You were signed out. Reload the page and sign in again.' : (body.error ?? 'That could not be done.');
  } catch {
    return 'The dashboard could not be reached. Try again.';
  }
}

/** Asks the publisher, through the dashboard's server, to read this client's numbers again now; resolves to an explanation when it could not. */
async function refreshAnalytics(brand: string): Promise<string | null> {
  try {
    const response = await fetch('/api/analytics-refresh', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brand }) });
    if (response.ok) return null;
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    return response.status === 401 ? 'You were signed out. Reload the page and sign in again.' : (body.error ?? 'The numbers could not be refreshed.');
  } catch {
    return 'The dashboard could not be reached. Try again.';
  }
}

/** This client's numbers for the last `days` days, read through the dashboard's server (which holds the secret). */
async function loadAnalytics(brand: string, days: number): Promise<AnalyticsData> {
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const response = await fetch(`/api/analytics?${new URLSearchParams({ brand, from, to })}`, { credentials: 'same-origin', cache: 'no-store' });
  if (response.status === 401) throw new Error('You were signed out. Reload the page and sign in again.');
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? 'The numbers could not be loaded.');
  return body as unknown as AnalyticsData;
}

async function saveWebsite(client: ClientSummary, website: string): Promise<string | null> {
  try {
    const response = await fetch('/api/clients?action=set-website', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brand: client.brand, website }) });
    if (response.status === 401) {
      location.replace('/login');
      return 'You were signed out.';
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) return messageOf(body) ?? `The server answered ${response.status}`;
    state.notice = { kind: 'ok', text: website ? 'Website saved.' : 'Website removed.' };
    await load();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Sends one plan change for a client added in the dashboard; resolves to an explanation when it did not work. */
async function changePlans(action: 'add-plan' | 'remove-plan' | 'set-limit' | 'set-logo-required' | 'set-approval-mode' | 'set-spend-cap' | 'set-posting-days' | 'set-brands-default' | 'set-brands-allowed', body: Record<string, unknown>, done: string): Promise<string | null> {
  try {
    const response = await fetch(`/api/clients?action=${action}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (response.status === 401) {
      location.replace('/login');
      return 'You were signed out.';
    }
    const reply: unknown = await response.json().catch(() => null);
    if (!response.ok) return messageOf(reply) ?? `The server answered ${response.status}`;
    state.notice = { kind: 'ok', text: done };
    await load();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const addPlan = (client: ClientSummary, plan: Record<string, unknown>): Promise<string | null> =>
  changePlans('add-plan', { brand: client.brand, plan }, 'Plan added. The posters will be made from the website and appear in Review for you to approve.');

const setLimit = (client: ClientSummary, limit: number): Promise<string | null> =>
  changePlans('set-limit', { brand: client.brand, limit }, `Limit saved: ${limit} poster${limit === 1 ? '' : 's'} a week for each channel. Plans already there stay as they are.`);

const setLogoRequired = (client: ClientSummary, required: boolean): Promise<string | null> =>
  changePlans('set-logo-required', { brand: client.brand, required }, required ? 'Saved: every poster for this client must carry the website\'s real logo.' : 'Saved: when the website has no usable logo, posters use the brand name as text.');

const setApprovalMode = (client: ClientSummary, mode: 'manual' | 'auto'): Promise<string | null> =>
  changePlans('set-approval-mode', { brand: client.brand, mode }, mode === 'auto'
    ? 'Saved: posters that pass the automatic checks are approved by the system and posted without waiting in Review.'
    : 'Saved: every poster waits in Review until a person approves it.');

const setSpendCap = (client: ClientSummary, cap: number | null): Promise<string | null> =>
  changePlans('set-spend-cap', { brand: client.brand, cap }, cap === null
    ? 'Saved: this client is back on the default monthly AI limit.'
    : `Saved: the AI may cost up to $${cap.toFixed(2)} a month for this client. Posters stop being made once it is reached.`);

const setPostingDays = (client: ClientSummary, days: PostingDaysData): Promise<string | null> =>
  changePlans('set-posting-days', { brand: client.brand, days }, Object.keys(days).length === 0
    ? 'Saved: every channel is back on the usual spread of days. Posts already written keep their days.'
    : 'Saved: new batches are written on these days. Posts already written keep their days.');

const setBrandsDefault = (value: number): Promise<string | null> =>
  changePlans('set-brands-default', { value }, `Saved: a customer may have ${brandCountWords(value, state.data?.brands?.unlimited ?? null)} unless set otherwise below. The app sees it at once.`);

const setBrandsAllowed = (product: string, group: string, name: string, value: number | null): Promise<string | null> =>
  changePlans('set-brands-allowed', { product, group, value }, value === null ? `Saved: ${name} is back on the default number of brands.` : `Saved: ${name} may have ${brandCountWords(value, state.data?.brands?.unlimited ?? null)}. The app sees it at once.`);

const removePlan = (client: ClientSummary, index: number): Promise<string | null> =>
  changePlans('remove-plan', { brand: client.brand, index }, 'Plan removed. Posters already made stay in Review; no more are made for it.');

/** Removes a client that was added in the dashboard, after asking. The server refuses while it still has channels. */
async function removeClient(client: ClientSummary): Promise<void> {
  if (!confirm(`Remove ${client.label}? This only removes the folder; nothing has been posted for it.`)) return;
  try {
    const response = await fetch('/api/clients?action=remove', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brand: client.brand }) });
    if (response.status === 401) return void location.replace('/login');
    const body: unknown = await response.json().catch(() => null);
    state.notice = response.ok ? { kind: 'ok', text: `${client.label} was removed.` } : { kind: 'warn', text: messageOf(body) ?? `Could not remove (${response.status}).` };
    if (response.ok) go({ page: 'clients' });
  } catch (error) {
    state.notice = { kind: 'warn', text: error instanceof Error ? error.message : String(error) };
  }
  await load();
}

/** Removes a hand-made post that has not gone out yet, after asking. */
async function deleteManualPost(post: StatusPost): Promise<void> {
  if (!confirm('Delete this post? It will not be sent.')) return;
  try {
    const response = await fetch(`/api/manual?action=delete&post=${encodeURIComponent(post.id)}`, { method: 'POST', credentials: 'same-origin' });
    if (response.status === 401) return void location.replace('/login');
    const body: unknown = await response.json().catch(() => null);
    state.notice = response.ok ? { kind: 'ok', text: 'The post was deleted.' } : { kind: 'warn', text: messageOf(body) ?? `Could not delete (${response.status}).` };
  } catch (error) {
    state.notice = { kind: 'warn', text: error instanceof Error ? error.message : String(error) };
  }
  dialog.close();
  await load();
}

const clientsContext: ClientsContext = {
  go,
  connectAds: (brand, mode) => location.assign(`/api/ads-start?brand=${encodeURIComponent(brand)}&mode=${mode}`),
  chooseAds,
  disconnectAds: (client) => void disconnectAds(client),
  adsPausedAll: () => state.data?.adCampaigns?.pausedAll === true,
  adsAct,
  uploadAdPicture,
  openCalendar: (brand) => {
    state.calendarClient = brand;
    state.channel = null;
    go({ page: 'calendar' });
  },
  postCard,
  postThumb: thumbnail,
  addChannel: openPicker,
  newPost: openNewPost,
  submitPost: submitNewPost,
  addClient: openAddClient,
  removeClient: (client) => void removeClient(client),
  saveWebsite,
  loadAnalytics,
  refreshAnalytics,
  addPlan,
  removePlan,
  setLimit,
  setLogoRequired,
  setApprovalMode,
  setSpendCap,
  setPostingDays,
  brands: () => state.data?.brands ?? null,
  setBrandsDefault,
  setBrandsAllowed,
  wantsPlanForm: (brand) => (planFormFor === brand ? ((planFormFor = null), true) : false),
  disconnect: (channel) => void disconnect(channel),
  allPaused: () => state.data?.pauses.all === true,
  setPause: (scope, id, paused) => void setPause(scope, id, paused),
};

function screen(): HTMLElement {
  const data = state.data;
  const route = state.route;
  if (route.page === 'help') {
    return helpPage(route.channel, (channel) => go({ page: 'help', channel }), render);
  }
  // The flow builder is its own window over the page (see flow-builder-page.ts); nothing is drawn underneath it.
  if (route.page === 'whatsapp' && route.flowId) return h('div', { class: 'panel-body' });
  if (route.page === 'whatsapp') return whatsappPage({ load: loadWhatsApp, send: sendWhatsApp, act: actWhatsApp, loadCrm: loadWhatsAppCrm, crm: actWhatsAppCrm }, route.section, route.brand, (section, brand) => go({ page: 'whatsapp', section, brand }), route.notice ?? null);
  if (route.page === 'inbox') {
    if (!data) return h('p', { class: 'empty' }, state.error ? 'Could not load the clients.' : 'Loading…');
    const withComments = summarizeClients(data, Date.now()).filter((c) => c.channels.some((ch) => ch.platform === 'instagram' || ch.platform === 'facebook')).map((c) => ({ brand: c.brand, label: c.label }));
    return inboxPage({ clients: withComments, brand: route.brand, go: (brand) => go({ page: 'inbox', brand }), load: loadInbox, act: actInbox, refresh: render });
  }
  if (route.page === 'review') return reviewPage(render, data ? summarizeClients(data, Date.now()) : null, setApprovalMode);
  if (route.page === 'clients' || route.page === 'client') {
    if (!data) return h('p', { class: 'empty' }, state.error ? 'Could not load the clients.' : 'Loading…');
    const clients = summarizeClients(data, Date.now());
    return route.page === 'clients'
      ? clientsPage(clients, clientsContext)
      : clientPage(clients.find((c) => c.brand === route.brand), route.tab, clientsContext);
  }
  return h('div', { class: 'panel-body' }, channelsPanel(), h('div', { class: 'cal' }, toolbar(), calendarBody()));
}

function render(): void {
  const scrolled = root.querySelector<HTMLElement>('.tbody');
  if (scrolled) state.gridScroll = scrolled.scrollTop;
  const pageScroll = window.scrollY;

  root.replaceChildren(h('div', { class: 'shell' }, rail(), h('section', { class: 'panel' }, panelHeader(), ...banners(), screen())));

  const grid = root.querySelector<HTMLElement>('.tbody');
  if (grid) grid.scrollTop = state.gridScroll ?? firstPostScroll(grid);
  window.scrollTo(0, pageScroll);
  syncFlowBuilder(state.route.page === 'whatsapp' ? { brand: state.route.brand, ...(state.route.flowId ? { flowId: state.route.flowId } : {}) } : null, { loadCrm: loadWhatsAppCrm });
}

/** Where to start the hourly grid: just above the earliest post shown, else a little before now. */
function firstPostScroll(grid: HTMLElement): number {
  const days = state.view === 'day' ? [state.cursor] : weekDays(state.cursor);
  const hours = visiblePosts().filter((p) => days.includes(dayKeyOf(p.date))).map((p) => hourOf(p.date));
  const target = Math.max(0, (hours.length ? Math.min(...hours) : hourOf(Date.now())) - 1);
  const rowHeight = grid.querySelector<HTMLElement>('.trow')?.offsetHeight ?? 0;
  return target * rowHeight;
}

function messageOf(body: unknown): string | null {
  const message = (body as { error?: unknown } | null)?.error;
  return typeof message === 'string' ? message : null;
}

async function load(): Promise<void> {
  if (state.loading) return;
  if (state.route.page === 'review') resetReview();
  state.loading = true;
  render();
  try {
    const response = await fetch('/api/data', { credentials: 'same-origin', cache: 'no-store' });
    if (response.status === 401) {
      location.replace('/login');
      return;
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new Error(messageOf(body) ?? `The server answered ${response.status}`);
    state.data = parseStatus(body);
    state.loadedAt = Date.now();
    state.error = null;
    if (state.channel && !state.data.channels.some((c) => channelKey(c) === state.channel)) state.channel = null;
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.loading = false;
    render();
    makeStatus.refresh();
  }
}

async function signOut(): Promise<void> {
  await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => undefined);
  location.replace('/login');
}

dialog.addEventListener('click', (event) => {
  if (event.target === dialog) dialog.close();
});
picker.addEventListener('click', (event) => {
  if (event.target === picker) picker.close();
});
document.addEventListener('visibilitychange', () => {
  const stale = !state.loadedAt || Date.now() - state.loadedAt > STALE_MS;
  if (document.visibilityState === 'visible' && stale) void load();
});
narrow.addEventListener('change', () => {
  state.gridScroll = null;
  render();
});

/** Set when Google found several locations, so the choice opens once the page is ready. */
let pickGoogleLocation = false;

/** After coming back from Facebook, Instagram, LinkedIn or Google the address says what happened; show it once and tidy the address. */
function readNoticeFromAddress(): void {
  const query = new URLSearchParams(location.search);
  const facebook = query.get('facebook');
  const linkedin = query.get('linkedin');
  const instagram = query.get('instagram');
  const google = query.get('google');
  const ads = query.get('ads');
  const reason = query.get('reason');
  if (!facebook && !linkedin && !instagram && !google && !ads) return;
  const facebookMessages: Record<string, { kind: 'ok' | 'warn'; text: string }> = {
    connected: { kind: 'ok', text: 'Facebook connected. Posts from now on will also go to the approved Pages.' },
    denied: { kind: 'warn', text: 'Facebook was not connected: the approval was cancelled.' },
    failed: { kind: 'warn', text: 'Facebook could not be connected. Try again, and choose at least one Page you manage.' },
    nopage: { kind: 'warn', text: 'No Facebook Page was approved. Try again, and choose at least one Page you manage.' },
    expired: { kind: 'warn', text: 'The Facebook approval took longer than 30 minutes, so it was stopped. Click Add channel and start again.' },
  };
  const linkedinMessages: Record<string, { kind: 'ok' | 'warn'; text: string }> = {
    connected: { kind: 'ok', text: 'LinkedIn connected. Posts from now on will also go to that profile.' },
    denied: { kind: 'warn', text: 'LinkedIn was not connected: the approval was cancelled.' },
    failed: { kind: 'warn', text: 'LinkedIn could not be connected. Try again and press Allow.' },
    expired: { kind: 'warn', text: 'The LinkedIn approval took longer than 30 minutes, so it was stopped. Start again.' },
  };
  const instagramMessages: Record<string, { kind: 'ok' | 'warn'; text: string }> = {
    connected: { kind: 'ok', text: 'Instagram connected. Posts from now on will also go to that account.' },
    denied: { kind: 'warn', text: 'Instagram was not connected: the approval was cancelled.' },
    failed: { kind: 'warn', text: 'Instagram could not be connected. It must be a Business or Creator account. Try again and press Allow.' },
    noaccount: { kind: 'warn', text: 'No Instagram Business or Creator account was chosen. Switch the account to a professional one, then try again.' },
    expired: { kind: 'warn', text: 'The Instagram approval took longer than 30 minutes, so it was stopped. Start again.' },
  };
  const googleMessages: Record<string, { kind: 'ok' | 'warn'; text: string }> = {
    connected: { kind: 'ok', text: 'Google connected. Posts from now on will also go to the listing as updates.' },
    denied: { kind: 'warn', text: 'Google was not connected: the approval was cancelled.' },
    failed: { kind: 'warn', text: 'Google could not be connected. Try again with the account that manages the listing.' },
    expired: { kind: 'warn', text: 'The Google approval took longer than 30 minutes, so it was stopped. Start again.' },
    nolocation: { kind: 'warn', text: 'That Google account manages no business location. The client must add it as a manager first.' },
  };
  const adsMessages: Record<string, { kind: 'ok' | 'warn'; text: string }> = {
    connected: { kind: 'ok', text: 'Paid ads connected. Nothing was created and no money was spent: the ad account was only read.' },
    denied: { kind: 'warn', text: 'Paid ads were not connected: the approval was cancelled.' },
    failed: { kind: 'warn', text: 'Paid ads could not be connected. Try again, and approve an ad account and a Page you manage.' },
    expired: { kind: 'warn', text: 'The approval took longer than 30 minutes, so it was stopped. Start again.' },
    'wrong-account': { kind: 'warn', text: 'That is not the Facebook account used for posting. Log in with the same account, or choose "a different Facebook account".' },
    'same-account': { kind: 'warn', text: 'That is the same Facebook account used for posting. Log in with another account, or choose "the same Facebook account".' },
    'in-use': { kind: 'warn', text: 'That ad account is already connected to another client.' },
    'no-ad-account': { kind: 'warn', text: 'No ad account was approved. Choose at least one ad account you manage.' },
    'no-page': { kind: 'warn', text: 'No Page was approved. Choose at least one Page you manage.' },
  };
  // Connecting Facebook for posting, after paid ads, with a choice of account that was not met.
  const accountRefusal: { kind: 'warn'; text: string } | null =
    facebook === 'failed' && reason === 'WRONG_ACCOUNT'
      ? { kind: 'warn', text: 'That is not the Facebook account used for paid ads. Log in with the same account, or choose "a different account".' }
      : facebook === 'failed' && reason === 'SAME_ACCOUNT'
        ? { kind: 'warn', text: 'That is the same Facebook account used for paid ads. Log in with another account, or choose "the same account".' }
        : null;
  if (google === 'choose') pickGoogleLocation = true;
  state.notice = accountRefusal ?? (ads ? adsMessages[ads] : google ? googleMessages[google] : instagram ? instagramMessages[instagram] : linkedin ? linkedinMessages[linkedin] : facebookMessages[facebook ?? '']) ?? null;
  history.replaceState(null, '', location.pathname);
}

window.addEventListener('hashchange', () => {
  state.notice = null;
  state.route = parseRoute(location.hash);
  render();
});

// What is being made for each client's plans, bottom right on every page.
const makeStatus = startMakeStatus({
  clients: () => summarizeClients(state.data ?? { generatedAt: '', pauses: NO_PAUSES, channels: [], posts: [], runway: [], costs: [] }, Date.now()).filter((c) => c.plans.length > 0).map((c) => ({ brand: c.brand, label: c.label, plans: c.plans })),
  calendar: () => state.data?.posts,
  // Not while the owner is on the Review page: loading resets what is open there.
  reloadCalendar: () => { if (state.route.page !== 'review') void load(); },
  openReview: () => go({ page: 'review' }),
});

applyStoredTheme();
readNoticeFromAddress();
loadPrefs();
render();
if (pickGoogleLocation) {
  picker.replaceChildren(googleLocationPicker((result) => { state.notice = result; void load(); }, () => picker.close()));
  picker.showModal();
}
void load();
setInterval(() => void load(), REFRESH_MS);
