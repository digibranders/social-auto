/** The "Store products" card on a client's page: make posts from the client's store link, then put the ones you want on the calendar. */
import { postChannelId } from './new-post.ts';
import type { ClientSummary } from './clients.ts';
import { button, h, platformLabel } from './ui.ts';

export interface StorePostView {
  id: string;
  title: string;
  price: string;
  caption: string;
}

interface Batch {
  origin: string;
  madeAt: string;
  posts: StorePostView[];
}

export type SubmitPost = (post: { brand: string; day: string; time: string; caption: string; picture: File; channels: string[] }) => Promise<string | null>;

const answerOf = async (response: Response): Promise<Record<string, unknown>> => {
  if (response.status === 401) location.replace('/login');
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) throw new Error(typeof body?.['error'] === 'string' ? body['error'] : `The server answered ${response.status}`);
  return body ?? {};
};

const send = async (body: Record<string, string>): Promise<Record<string, unknown>> =>
  answerOf(await fetch('/api/store', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));

const imageUrl = (brand: string, batch: Batch, id: string): string => `/api/store?brand=${encodeURIComponent(brand)}&view=image&id=${id}&v=${encodeURIComponent(batch.madeAt)}`;

/** Hand-made posts take JPG pictures; the engine draws PNG. */
async function asJpeg(url: string): Promise<File> {
  const response = await fetch(url, { credentials: 'same-origin' });
  if (!response.ok) throw new Error('The picture could not be loaded.');
  const bitmap = await createImageBitmap(await response.blob());
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.92));
  if (!blob) throw new Error('The picture could not be converted.');
  return new File([blob], 'product.jpg', { type: 'image/jpeg' });
}

const storeLinkKey = (brand: string): string => `store-link:${brand}`;

/** Keeps the store address written in the Add a client window, to fill the Store products box on that client's page. */
export function rememberStoreLink(brand: string, link: string): void {
  try {
    sessionStorage.setItem(storeLinkKey(brand), link);
  } catch {
    // Private browsing may refuse storage; the box is then simply empty.
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const tomorrow = (): string => {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function postRow(client: ClientSummary, batch: Batch, post: StorePostView, submit: SubmitPost): HTMLElement {
  const caption = h('textarea', { class: 'text-input', rows: '5', 'aria-label': `Caption for ${post.title}` }, post.caption);
  const day = h('input', { type: 'date', class: 'btn', 'aria-label': 'Day', value: tomorrow() });
  const time = h('input', { type: 'time', class: 'btn', 'aria-label': 'Time', value: '10:00' });
  const note = h('p', { class: 'muted', role: 'status' });
  const channels = client.channels.flatMap((channel) => {
    const id = postChannelId(channel);
    // A client added in the dashboard posts only to its own accounts, never to the team's shared Instagram.
    return id === null || (client.added && !channel.id) ? [] : [{ id, box: h('input', { type: 'checkbox', checked: 'checked' }), label: platformLabel(channel.platform) }];
  });
  const add: HTMLButtonElement = button('Add to calendar', 'btn btn-primary', () => {
    void (async () => {
      const chosen = channels.filter((c) => c.box.checked).map((c) => c.id);
      if (chosen.length === 0) {
        note.textContent = 'Choose at least one channel.';
        return;
      }
      add.disabled = true;
      note.textContent = 'Checking the price and stock in the store…';
      try {
        const checked = await send({ action: 'check', brand: client.brand, id: post.id });
        if (checked['ok'] !== true) throw new Error(`Held, not added: ${String(checked['reason'])}. Make the posts again.`);
        const picture = await asJpeg(imageUrl(client.brand, batch, post.id));
        note.textContent = (await submit({ brand: client.brand, day: day.value, time: time.value, caption: caption.value, picture, channels: chosen })) ?? 'Added.';
      } catch (error) {
        note.textContent = messageOf(error);
      }
      add.disabled = false;
    })();
  });
  return h(
    'li',
    { class: 'store-post' },
    h('img', { src: imageUrl(client.brand, batch, post.id), alt: `Post for ${post.title}`, width: '300', height: '300' }),
    h(
      'div',
      { class: 'store-post-body' },
      h('h3', {}, `${post.title} · ${post.price}`),
      caption,
      channels.length === 0
        ? h('p', { class: 'muted' }, 'Connect a channel to add this to the calendar.')
        : h('div', { class: 'channel-checks' }, ...channels.map((c) => h('label', { class: 'check-row' }, c.box, h('span', {}, c.label)))),
      h('div', { class: 'actions' }, day, time, channels.length === 0 ? null : add),
      note,
    ),
  );
}

/** The page redraws whenever its data is read again; the card is kept so that words and dates being edited are not lost. */
const cards = new Map<string, HTMLElement>();

export function storeCard(client: ClientSummary, submit: SubmitPost): HTMLElement {
  const key = [client.brand, ...client.channels.map((c) => c.id ?? c.platform)].join('|');
  const kept = cards.get(key) ?? buildStoreCard(client, submit);
  cards.set(key, kept);
  return kept;
}

function buildStoreCard(client: ClientSummary, submit: SubmitPost): HTMLElement {
  const input = h('input', { type: 'text', class: 'text-input', 'aria-label': 'Store link', maxlength: '200', autocomplete: 'off', inputmode: 'url', placeholder: 'e.g. bluetokaicoffee.com', value: client.website ?? '' });
  try {
    input.value = sessionStorage.getItem(storeLinkKey(client.brand)) ?? '';
  } catch {
    input.value = '';
  }
  const note = h('p', { class: 'muted', role: 'status' });
  const list = h('ul', { class: 'store-posts' });
  const draw = (batch: Batch | null): void => {
    list.replaceChildren(...(batch ? batch.posts.map((post) => postRow(client, batch, post, submit)) : []));
    if (batch) note.textContent = `${batch.posts.length} posts from ${batch.origin}. Prices and photos are the store's own.`;
  };
  const make: HTMLButtonElement = button('Make posts', 'btn btn-primary', () => {
    void (async () => {
      if (!input.value.trim()) return;
      make.disabled = true;
      note.textContent = 'Reading the store…';
      try {
        draw((await send({ action: 'make', brand: client.brand, site: input.value }))['batch'] as Batch);
      } catch (error) {
        note.textContent = messageOf(error);
      }
      make.disabled = false;
    })();
  });
  void fetch(`/api/store?brand=${encodeURIComponent(client.brand)}`, { credentials: 'same-origin' })
    .then(answerOf)
    .then((answer) => draw(answer['batch'] as Batch | null))
    .catch((error: unknown) => (note.textContent = messageOf(error)));
  return h('div', { class: 'panel-card store-card' }, h('div', { class: 'card-head' }, h('h2', {}, 'Store products')), h('p', { class: 'muted' }, 'Paste the client’s online store link. Posts are made from its products, with the real photo and price.'), h('div', { class: 'website-row' }, input, make), note, list);
}
